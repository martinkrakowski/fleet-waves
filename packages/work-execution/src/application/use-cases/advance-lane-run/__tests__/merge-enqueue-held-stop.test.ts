/**
 * A force stop of a run whose merge hand-off closed as held: the run's parked queue entry is
 * dropped before the run stops, only that entry is ever dropped, and every unreadable or refused
 * answer waits instead of stopping. In-memory fakes only.
 */

import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import type { AttemptRecord, CollectedAttemptArtifacts, WorkOrderRecord } from '../../../../domain/execution-records.js';
import { LaneRun } from '../../../../domain/entities/LaneRun.js';
import type { LaneRunRecord } from '../../../../domain/lane-run-records.js';
import { buildLaneRunStepKey, laneRunMergeEnqueueKey, laneRunPremergeKey, laneRunStopForceKey } from '../../../../domain/lane-run-keys.js';
import { laneRunConductEntry, laneRunIntentEntry, laneRunResultEntry } from '../../../../domain/lane-run-step-facts.js';
import { laneRunJournalState } from '../../../../domain/lane-run-journal.js';
import { LaneRunRepositoryAdapter } from '../../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { AttemptRepositoryAdapter } from '../../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { AdvanceLaneRunUseCase } from '../../AdvanceLaneRunUseCase.use-case.js';
import type { AdvanceLaneRunDependencies } from '../../AdvanceLaneRunUseCase.use-case.js';
import { dropHeldMergeEntryForForceStop } from '../merge-enqueue.js';
import type { AdvanceStepContext, GatheredLaneRunFacts } from '../step-context.js';

const NOW = '2026-10-27T10:00:00.000Z';
const LATER = '2026-10-27T10:01:00.000Z';
const LEASE_UNTIL = '2026-10-27T10:05:00.000Z';
const HOLDER = 'driver';
const COMMIT = 'a'.repeat(40);
const HEAD12 = COMMIT.slice(0, 12);
const RUN_ID = 'run-01JB0000000000000000000000';
const OTHER_RUN_ID = 'run-01JB0000000000000000000001';
const MINTED = '01JB000000000000000000000A';
const REPOSITORY = { owner: 'acme', repo: 'app' };
const WAITING = { outcome: 'waiting', reason: 'merge-train' };
const INCONSISTENT = { outcome: 'waiting', reason: 'facts-inconsistent' };
const dropped = () => ({ outcome: 'dropped' });

function heldEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    entryId: MINTED,
    repository: REPOSITORY,
    pullRequest: 7,
    state: 'parked',
    reason: 'veto-hold',
    supersedes: null,
    headOid: COMMIT,
    runId: RUN_ID,
    ...overrides,
  };
}

interface Scenario {
  readonly list?: () => unknown;
  /** Absent: `dropMergeEntry` is not wired. */
  readonly drop?: () => unknown;
  readonly journal?: () => unknown;
  readonly minted?: string | null;
  readonly withQueue?: boolean;
  readonly head12?: string;
  readonly halted?: boolean;
}

async function runDrop(scenario: Scenario) {
  const drops: unknown[] = [];
  const drop = scenario.drop;
  const minted = scenario.minted === undefined ? MINTED : scenario.minted;
  const defaultJournal = () => (minted === null ? [] : [{
    kind: 'intent', runId: RUN_ID, key: `${RUN_ID}/r0/merge-enqueue@${HEAD12}`, mintedId: minted,
  }]);
  const ctx = {
    deps: {
      ...(scenario.withQueue === false
        ? {}
        : {
            mergeQueue: {
              listMergeEntries: async () => (scenario.list ?? (() => [heldEntry()]))(),
              ...(drop === undefined
                ? {}
                : {
                    dropMergeEntry: async (command: unknown) => {
                      drops.push(command);
                      return drop();
                    },
                  }),
            },
            forgeRepository: REPOSITORY,
          }),
      runJournal: {
        listForRun: async () => (scenario.journal ?? defaultJournal)(),
        listForKey: async () => (minted === null ? [] : [{ kind: 'intent', mintedId: minted }]),
      },
    },
  } as unknown as AdvanceStepContext;
  const record = { runId: RUN_ID, prNumber: 7, round: 0, tier: 2, revision: 1 } as unknown as LaneRunRecord;
  const gathered = {
    facts: { head12: scenario.head12 ?? HEAD12, stopMode: 'force', halted: scenario.halted ?? false, mergeEnqueue: 'held' },
    latestAttempt: { artifacts: { headCommit: COMMIT } },
  } as unknown as GatheredLaneRunFacts;
  const request = { runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, halted: false, nowIso: NOW };
  const outcome = await dropHeldMergeEntryForForceStop(ctx, record, gathered, request);
  return { outcome, drops };
}

describe('dropHeldMergeEntryForForceStop', () => {
  it('drops the parked veto-hold entry and lets the run stop', async () => {
    const run = await runDrop({ drop: dropped });
    expect(run.outcome).toBeNull();
    expect(run.drops).toEqual([{ entryId: MINTED, deadlineIso: '2026-10-27T10:01:00.000Z' }]);
  });

  it('waits without a queue write while the conductor is halted', async () => {
    const run = await runDrop({ drop: dropped, halted: true });
    expect(run.outcome).toEqual(WAITING);
    expect(run.drops).toEqual([]);
  });

  it('drops the successor at the tip, not the superseded entry', async () => {
    const successor = '01JB000000000000000000000B';
    const run = await runDrop({
      list: () => [heldEntry({ state: 'superseded' }), heldEntry({ entryId: successor, supersedes: MINTED })],
      drop: dropped,
    });
    expect(run.outcome).toBeNull();
    expect(run.drops).toMatchObject([{ entryId: successor }]);
  });

  it.each(['dropped', 'superseded'])('lets the run stop without a drop when the entry is already %s', async (state) => {
    const run = await runDrop({ list: () => [heldEntry({ state })], drop: dropped });
    expect(run.outcome).toBeNull();
    expect(run.drops).toEqual([]);
  });

  it('lets the run stop when the queue holds no entry for the run', async () => {
    const run = await runDrop({ list: () => [], drop: dropped });
    expect(run.outcome).toBeNull();
    expect(run.drops).toEqual([]);
  });

  it('never drops a live duplicate another actor enqueued at the head', async () => {
    const run = await runDrop({
      list: () => [heldEntry({ entryId: '01JB000000000000000000000C', runId: OTHER_RUN_ID, state: 'queued', reason: null })],
      drop: dropped,
    });
    expect(run.outcome).toBeNull();
    expect(run.drops).toEqual([]);
  });

  it('returns a wait when dropMergeEntry is missing on force stop of a held run', async () => {
    const run = await runDrop({});
    expect(run.outcome).toEqual(WAITING);
  });

  it('returns a wait when the merge queue is not wired', async () => {
    const run = await runDrop({ withQueue: false });
    expect(run.outcome).toEqual(WAITING);
  });

  it('returns facts-inconsistent when held force-stop inputs or minted id are missing', async () => {
    expect((await runDrop({ drop: dropped, minted: null })).outcome).toEqual(INCONSISTENT);
    expect((await runDrop({ drop: dropped, head12: 'b'.repeat(12) })).outcome).toEqual(INCONSISTENT);
  });

  it('returns merge-train wait when listMergeEntries throws or returns non-array', async () => {
    const throwing = await runDrop({
      list: () => {
        throw new Error('queue down');
      },
      drop: dropped,
    });
    expect(throwing.outcome).toEqual(WAITING);
    for (const answer of [null, { notAList: true }]) {
      const run = await runDrop({ list: () => answer, drop: dropped });
      expect(run.outcome).toEqual(WAITING);
      expect(run.drops).toEqual([]);
    }
  });

  it('returns merge-train wait when a queue entry is malformed or has a throwing getter', async () => {
    const throwingGetter = {
      get repository(): never {
        throw new Error('boom');
      },
    };
    for (const hostile of [null, 7, throwingGetter, { repository: REPOSITORY, pullRequest: 7, entryId: 5 }]) {
      const run = await runDrop({ list: () => [hostile, heldEntry()], drop: dropped });
      expect(run.outcome).toEqual(WAITING);
      expect(run.drops).toEqual([]);
    }
  });

  it('ignores an entry that is readably for another pull request', async () => {
    const run = await runDrop({ list: () => [heldEntry({ pullRequest: 9 }), heldEntry()], drop: dropped });
    expect(run.outcome).toBeNull();
    expect(run.drops).toHaveLength(1);
  });

  it.each(['merging', 'merged'])('returns merge-train wait without dropping when the tip is %s', async (state) => {
    const run = await runDrop({ list: () => [heldEntry({ state, reason: null })], drop: dropped });
    expect(run.outcome).toEqual(WAITING);
    expect(run.drops).toEqual([]);
  });

  it('returns merge-train wait when dropMergeEntry throws or refuses', async () => {
    const throwing = await runDrop({
      drop: () => {
        throw new Error('write failed');
      },
    });
    expect(throwing.outcome).toEqual(WAITING);
    for (const answer of [{ outcome: 'refused', reason: 'unknown-entry' }, { outcome: 'refused', reason: 'invalid-entry-id' }]) {
      expect((await runDrop({ drop: () => answer })).outcome).toEqual(WAITING);
    }
  });

  it('a force stop drops the entry of the last hand-off', async () => {
    const first = '01JB000000000000000000000D';
    const second = '01JB000000000000000000000E';
    const firstKey = `${RUN_ID}/r0/merge-enqueue@${HEAD12}`;
    const secondKey = `${RUN_ID}/r0/merge-enqueue@${HEAD12}/retry1`;
    const journal = () => [
      { kind: 'intent', runId: RUN_ID, key: firstKey, mintedId: first },
      { kind: 'result', runId: RUN_ID, key: firstKey, outcome: 'completed', reasonCode: 'merge-held' },
      { kind: 'intent', runId: RUN_ID, key: secondKey, mintedId: second },
      { kind: 'result', runId: RUN_ID, key: secondKey, outcome: 'completed', reasonCode: 'merge-held' },
    ];
    const run = await runDrop({
      journal,
      list: () => [heldEntry({ entryId: first }), heldEntry({ entryId: second })],
      drop: dropped,
    });
    expect(run.outcome).toBeNull();
    expect(run.drops).toEqual([{ entryId: second, deadlineIso: '2026-10-27T10:01:00.000Z' }]);

    const unreadable = await runDrop({
      journal: () => {
        throw new Error('journal down');
      },
      drop: dropped,
    });
    expect(unreadable.outcome).toEqual(WAITING);
    expect(unreadable.drops).toEqual([]);

    const absent = await runDrop({
      journal: () => [{ kind: 'intent', runId: RUN_ID, key: `${RUN_ID}/r1/merge-enqueue@${HEAD12}`, mintedId: second }],
      drop: dropped,
    });
    expect(absent.outcome).toEqual(INCONSISTENT);
    expect(absent.drops).toEqual([]);
  });
});

// Through the whole advance: the wiring that calls the drop before the run enters stopped.

const BASE_RECORD = {
  version: 1,
  runId: RUN_ID,
  workOrderId: 'wo-example-1',
  tier: 2,
  seatPlanRef: 'a'.repeat(64),
  cursors: { 'first-pass': 0, fix: null, review: null },
  round: 0,
  attemptIds: ['attempt-example-1'],
  prNumber: 7,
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

const COLLECTED_ARTIFACTS: CollectedAttemptArtifacts = {
  headCommit: COMMIT,
  commitsSinceBase: [COMMIT],
  collectedArtifactPaths: [],
  notes: 'present',
};

const WORK_ORDER: WorkOrderRecord = {
  id: 'wo-example-1',
  projectId: 'project-example-1',
  taskId: 'task-example-1',
  laneId: 'lane-example-1',
  repository: 'repo-example-1',
  baseCommit: COMMIT,
  ownedPaths: ['src'],
  policyRevision: 'policy-example-1',
  prerequisiteWorkOrderIds: [],
  state: 'approved',
  revision: 1,
  createdAtIso: NOW,
  updatedAtIso: NOW,
};

const COLLECTED_ATTEMPT: AttemptRecord = {
  id: 'attempt-example-1',
  workOrderId: 'wo-example-1',
  kind: 'initial',
  fixNumber: 0,
  priorAttemptId: null,
  worktreePath: '/tmp/opencode/wo-example-1/wt-example-1',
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
    model: 'model-example-1',
    variant: null,
  },
  seatPlan: SEAT_PLAN,
  seatSelection: {
    role: 'first-pass',
    seatIndex: 0,
    seatId: 'fp-1',
    model: 'model-example-1',
    tool: 'opencode',
    variant: null,
    agent: null,
  },
  stopReason: 'none',
  createdAtIso: NOW,
  updatedAtIso: NOW,
};

function must<T extends { readonly ok: boolean }>(built: T): Extract<T, { ok: true }> {
  expect(built.ok).toBe(true);
  return built as Extract<T, { ok: true }>;
}

interface Wired {
  readonly runJournal: LaneRunJournalAdapter;
  readonly deps: AdvanceLaneRunDependencies;
  readonly drops: unknown[];
  readonly queue: Record<string, unknown>[];
}

async function heldRun(options: { readonly dropWired?: boolean } = {}): Promise<Wired> {
  const record = LaneRun.create(BASE_RECORD);
  if (!record.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attemptRepo = new AttemptRepositoryAdapter();
  const drops: unknown[] = [];
  const queue: Record<string, unknown>[] = [heldEntry()];
  expect((await runRepo.create(record.value.toRecord())).outcome).toBe('saved');
  expect(
    (await runRepo.acquireLease(RUN_ID, { holderId: HOLDER, observedFence: 0, leaseUntilIso: LEASE_UNTIL, nowIso: NOW })).outcome,
  ).toBe('saved');
  await attemptRepo.saveAttempt(COLLECTED_ATTEMPT);
  const workOrders = new Map<string, WorkOrderRecord>([['wo-example-1', { ...WORK_ORDER }]]);
  let next = 0;
  const newUlid = () => '01JB00000000000000000000' + String((next += 1)).padStart(2, '0');
  const deps = {
    runRepo,
    runJournal,
    attemptRepo,
    executionJournal: new ExecutionJournalAdapter(),
    isProxy: types.isProxy,
    artifactPort: {
      readBriefManifest: async () => '{}',
      readBriefFile: async () => '',
      verifyArtifactManifest: async () => ({ outcome: 'missing' }),
    },
    reconcileAttempt: { reconcileAttempt: async () => { throw new Error('reconcileAttempt must not be called'); } },
    stopAttempt: { stopAttempt: async () => ({ outcome: 'refused', reason: 'must not be called' }) },
    admission: { admit: async () => ({ outcome: 'admitted' }) },
    workOrderRepo: { findWorkOrderById: async () => WORK_ORDER },
    workOrderRelease: {
      saveWorkOrder: async (saved: WorkOrderRecord) => {
        workOrders.set(saved.id, saved);
      },
      findWorkOrderById: async (id: string) => workOrders.get(id) ?? null,
    },
    newUlid,
    forgeRepository: REPOSITORY,
    enqueueMerge: { enqueue: async () => ({ outcome: 'enqueued' }) },
    mergeQueue: {
      listMergeEntries: async () => queue,
      ...(options.dropWired === false
        ? {}
        : {
            dropMergeEntry: async (command: { entryId: string }) => {
              drops.push(command);
              const hit = queue.find((entry) => entry.entryId === command.entryId);
              if (hit !== undefined) {
                hit.state = 'dropped';
                hit.reason = 'operator-dropped';
              }
              return { outcome: 'dropped' };
            },
          }),
    },
  } as unknown as AdvanceLaneRunDependencies;
  const append = async (entry: Parameters<LaneRunJournalAdapter['append']>[0]) =>
    expect((await runJournal.append(entry)).outcome).toBe('appended');
  await append(laneRunConductEntry(newUlid(), RUN_ID, 'merging', NOW));
  const accept = must(buildLaneRunStepKey({ runId: RUN_ID, round: 0, step: 'accept', seatIndex: 0, attemptOrdinal: null, head12: HEAD12, retry: null })).key;
  await append(laneRunIntentEntry(newUlid(), RUN_ID, accept, null, NOW));
  await append(laneRunResultEntry(newUlid(), RUN_ID, accept, 'completed', 'accepted', NOW));
  const premerge = must(laneRunPremergeKey(RUN_ID, 0, HEAD12)).key;
  await append(laneRunIntentEntry(newUlid(), RUN_ID, premerge, 'forge-01JB00000000000000000000', NOW));
  await append(laneRunResultEntry(newUlid(), RUN_ID, premerge, 'completed', 'premerge-success', NOW));
  const enqueue = must(laneRunMergeEnqueueKey(RUN_ID, 0, HEAD12)).key;
  await append(laneRunIntentEntry(newUlid(), RUN_ID, enqueue, MINTED, NOW));
  await append(laneRunResultEntry(newUlid(), RUN_ID, enqueue, 'completed', 'merge-held', NOW, 'veto-hold'));
  const stop = must(laneRunStopForceKey(RUN_ID, 'web')).key;
  await append({ ...laneRunIntentEntry(newUlid(), RUN_ID, stop, null, NOW), mode: 'force', expectedRevision: 1 });
  return { runJournal, deps, drops, queue };
}

async function advance(wired: Wired) {
  return new AdvanceLaneRunUseCase(wired.deps).advanceLaneRun({
    runId: RUN_ID,
    lease: { holderId: HOLDER, fence: 1 },
    halted: false,
    nowIso: LATER,
  });
}

async function stateOf(wired: Wired) {
  return laneRunJournalState(await wired.runJournal.listForRun(RUN_ID), RUN_ID);
}

describe('AdvanceLaneRunUseCase force stop of a held run', () => {
  it('drops the parked veto-hold entry and then enters stopped', async () => {
    const wired = await heldRun();
    expect(await advance(wired)).toEqual({ outcome: 'entered', state: 'stopped' });
    expect(wired.drops).toMatchObject([{ entryId: MINTED }]);
    expect(wired.queue[0]).toMatchObject({ state: 'dropped' });
    expect(await stateOf(wired)).toBe('stopped');
  });

  it('is idempotent when the entry is already dropped', async () => {
    const wired = await heldRun();
    wired.queue[0] = heldEntry({ state: 'dropped', reason: 'operator-dropped' });
    expect(await advance(wired)).toEqual({ outcome: 'entered', state: 'stopped' });
    expect(wired.drops).toEqual([]);
  });

  it.each(['queued', 'merging'])('enters stopped without a drop when the only entry is under the other repository name and %s', async (state) => {
    const wired = await heldRun();
    Object.assign(wired.deps, { forgeRepository: { owner: 'martinkrakowski', repo: 'fleet-waves' } });
    wired.queue[0] = heldEntry({ repository: { owner: 'martinkrakowski', repo: 'fleet-v2' }, state, reason: null });
    expect(await advance(wired)).toEqual({ outcome: 'entered', state: 'stopped' });
    expect(wired.drops).toEqual([]);
    expect(wired.queue[0]).toMatchObject({ state });
  });

  it('waits without stopping when the drop is not wired', async () => {
    const wired = await heldRun({ dropWired: false });
    expect(await advance(wired)).toEqual(WAITING);
    expect(await stateOf(wired)).toBe('merging');
    expect(wired.queue[0]).toMatchObject({ state: 'parked' });
  });
});
