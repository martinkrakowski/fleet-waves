/**
 * A recorded force stop over an unread pending gate intent: the run closes the intent with one
 * final `overtaken` result, calls no gate or stop port, and the next advance enters `stopped`.
 * Every store is in-memory; no runner, no subprocess, no network.
 */

import { describe, expect, it } from 'vitest';
import { types } from 'node:util';

import type { AttemptRecord, CollectedAttemptArtifacts, WorkOrderRecord } from '../../../domain/execution-records.js';
import { LaneRun } from '../../../domain/entities/LaneRun.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import type { LaneRunStateValue } from '../../../domain/value-objects/LaneRunState.vo.js';
import {
  buildLaneRunStepKey,
  laneRunMergeEnqueueKey,
  laneRunStopForceKey,
  laneRunStopKey,
} from '../../../domain/lane-run-keys.js';
import type { MergeQueueEntryRecord } from '../../../domain/merge-queue-records.js';
import {
  laneRunConductEntry,
  laneRunIntentEntry,
  laneRunResultEntry,
} from '../../../domain/lane-run-step-facts.js';
import { laneRunJournalPendingIntent, laneRunJournalState } from '../../../domain/lane-run-journal.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import type { StopAttemptRequest } from '../../ports/in/StopAttemptPort.in-port.js';
import type { EvaluateAttemptGateRequest } from '../../ports/in/EvaluateAttemptGatePort.in-port.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { AdvanceLaneRunUseCase } from '../AdvanceLaneRunUseCase.use-case.js';
import type { AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';
import { simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-10-27T10:00:00.000Z';
const LATER = '2026-10-27T10:01:00.000Z';
const LEASE_UNTIL = '2026-10-27T10:05:00.000Z';
const HOLDER = 'driver';
const COMMIT = 'a'.repeat(40);
const HEAD12 = 'a'.repeat(12);
const WORKTREE = '/tmp/opencode/wo-example-1/wt-example-1';
const PROSE = '# brief\n';
const MANIFEST_JSON = JSON.stringify({ stepLimit: 100, timeLimitSeconds: 2700, expectedArtifacts: [] });
const SHA = simpleDeterministicHexDigest(PROSE + '\n' + MANIFEST_JSON);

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
  worktreePath: WORKTREE,
  baseCommit: COMMIT,
  state: 'collected',
  outcome: null,
  briefDigest: SHA,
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

function runRecord(overrides: Record<string, unknown> = {}): LaneRunRecord {
  const result = LaneRun.create({ ...BASE_RECORD, ...overrides });
  expect(result.success).toBe(true);
  if (!result.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  return result.value.toRecord();
}

function gateKey(): string {
  const built = buildLaneRunStepKey({
    runId: RUN_ID, round: 0, step: 'gate', seatIndex: 0, attemptOrdinal: null, head12: HEAD12, retry: null,
  });
  expect(built.ok).toBe(true);
  if (!built.ok) {
    throw new Error('fixture must build a gate key');
  }
  return built.key;
}

interface Harness {
  readonly runRepo: LaneRunRepositoryAdapter;
  readonly runJournal: LaneRunJournalAdapter;
  readonly stopRequests: StopAttemptRequest[];
  readonly gateRequests: EvaluateAttemptGateRequest[];
  readonly workOrders: Map<string, WorkOrderRecord>;
  readonly deps: AdvanceLaneRunDependencies;
}

/** The dependency set with its `readonly` markers lifted, so a test may wire extra ports into it. */
type MutableDeps = { -readonly [K in keyof AdvanceLaneRunDependencies]: AdvanceLaneRunDependencies[K] };

/**
 * `refuseResults` makes the journal refuse every result append, to pin the refusal path.
 * `wire` mutates the freshly built dependencies (extra ports such as a merge queue) before the
 * harness is returned.
 */
async function makeHarness(
  record: LaneRunRecord,
  refuseResults = false,
  wire?: (deps: MutableDeps) => void,
): Promise<Harness> {
  const runRepo = new LaneRunRepositoryAdapter();
  const journal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const runJournal = refuseResults
    ? Object.assign(Object.create(journal) as LaneRunJournalAdapter, {
        append: async (entry: LaneRunJournalEntryRecord, ...rest: unknown[]) =>
          entry.kind === 'result'
            ? ({ outcome: 'refused', reason: 'stale-fence', detail: null } as const)
            : (journal.append as (...a: unknown[]) => Promise<unknown>)(entry, ...rest),
      })
    : journal;
  const attemptRepo = new AttemptRepositoryAdapter();
  const stopRequests: StopAttemptRequest[] = [];
  const gateRequests: EvaluateAttemptGateRequest[] = [];
  const workOrders = new Map<string, WorkOrderRecord>([['wo-example-1', { ...WORK_ORDER }]]);
  let next = 0;
  const created = await runRepo.create(record);
  expect(created.outcome).toBe('saved');
  const leased = await runRepo.acquireLease(record.runId, {
    holderId: HOLDER, observedFence: 0, leaseUntilIso: LEASE_UNTIL, nowIso: NOW,
  });
  expect(leased.outcome).toBe('saved');
  await attemptRepo.saveAttempt(COLLECTED_ATTEMPT);
  const deps: AdvanceLaneRunDependencies = {
    runRepo,
    runJournal,
    attemptRepo,
    executionJournal: new ExecutionJournalAdapter(),
    isProxy: types.isProxy,
    artifactPort: {
      readBriefManifest: async () => MANIFEST_JSON,
      readBriefFile: async () => PROSE,
      verifyArtifactManifest: async () => ({ outcome: 'missing' }) as never,
    },
    reconcileAttempt: {
      reconcileAttempt: async () => {
        throw new Error('reconcileAttempt must not be called');
      },
    },
    admission: { admit: async () => ({ outcome: 'admitted' }) },
    workOrderRepo: { findWorkOrderById: async () => WORK_ORDER },
    workOrderRelease: {
      saveWorkOrder: async (saved: WorkOrderRecord) => {
        workOrders.set(saved.id, saved);
      },
      findWorkOrderById: async (id: string) => workOrders.get(id) ?? null,
    },
    newUlid: () => {
      const id = '01JB00000000000000000000' + String(next).padStart(2, '0');
      next += 1;
      return id;
    },
    stopAttempt: {
      stopAttempt: async (request) => {
        stopRequests.push(request);
        return { outcome: 'refused', reason: 'must not be called' };
      },
    },
    evaluateAttemptGate: {
      evaluateAttemptGate: async (request) => {
        gateRequests.push(request);
        return { verdict: 'passed' };
      },
    },
  };
  wire?.(deps);
  return { runRepo, runJournal, stopRequests, gateRequests, workOrders, deps };
}

function advance(harness: Harness) {
  return new AdvanceLaneRunUseCase(harness.deps).advanceLaneRun({
    runId: RUN_ID,
    lease: { holderId: HOLDER, fence: 1 },
    halted: false,
    nowIso: LATER,
  });
}

async function conduct(harness: Harness, state: LaneRunStateValue): Promise<void> {
  const appended = await harness.runJournal.append(laneRunConductEntry(harness.deps.newUlid(), RUN_ID, state, NOW));
  expect(appended.outcome).toBe('appended');
}

async function appendGateIntent(harness: Harness): Promise<void> {
  const appended = await harness.runJournal.append(laneRunIntentEntry(harness.deps.newUlid(), RUN_ID, gateKey(), null, NOW));
  expect(appended.outcome).toBe('appended');
}

async function appendStopIntent(harness: Harness, mode: 'graceful' | 'force'): Promise<void> {
  const built = mode === 'force' ? laneRunStopForceKey(RUN_ID, 'web') : laneRunStopKey(RUN_ID, 'web');
  expect(built.ok).toBe(true);
  if (!built.ok) {
    throw new Error('fixture must build a stop key');
  }
  const entry = { ...laneRunIntentEntry(harness.deps.newUlid(), RUN_ID, built.key, null, NOW), mode, expectedRevision: 1 };
  const appended = await harness.runJournal.append(entry);
  expect(appended.outcome).toBe('appended');
}

/** A gating run with an unread gate intent and a recorded stop of the given mode. */
async function gatingWithUnreadGate(mode: 'graceful' | 'force', refuseResults = false): Promise<Harness> {
  const harness = await makeHarness(runRecord(), refuseResults);
  await conduct(harness, 'gating');
  await appendGateIntent(harness);
  await appendStopIntent(harness, mode);
  return harness;
}

describe('AdvanceLaneRunUseCase force stop over an unread gate intent', () => {
  it('a force stop abandons the unread gate intent with overtaken / gate-abandoned-on-stop and calls no port', async () => {
    const harness = await gatingWithUnreadGate('force');

    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'gate',
      key: gateKey(),
      result: 'overtaken',
      reasonCode: 'gate-abandoned-on-stop',
    });

    const entries = await harness.runJournal.listForKey(gateKey());
    const results = entries.filter((entry) => entry.kind === 'result');
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ outcome: 'overtaken', reasonCode: 'gate-abandoned-on-stop' });
    expect(harness.gateRequests).toHaveLength(0);
    expect(harness.stopRequests).toHaveLength(0);
  });

  it('the next advance after the abandon enters stopped and releases the work order', async () => {
    const harness = await gatingWithUnreadGate('force');
    await advance(harness);

    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'stopped' });

    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(laneRunJournalState(entries, RUN_ID)).toBe('stopped');
    expect(laneRunJournalPendingIntent(entries, RUN_ID)).toBeNull();
    expect(harness.workOrders.get('wo-example-1')).toMatchObject({ state: 'stopped' });
    expect(harness.gateRequests).toHaveLength(0);
    expect(harness.stopRequests).toHaveLength(0);
  });

  it('late gate result for abandoned key is refused with result-after-final', async () => {
    const harness = await gatingWithUnreadGate('force');
    await advance(harness);

    const late = await harness.runJournal.append(
      laneRunResultEntry(harness.deps.newUlid(), RUN_ID, gateKey(), 'completed', 'gate-passed', LATER),
    );

    expect(late).toEqual({ outcome: 'refused', reason: 'result-after-final', detail: null });
    const results = (await harness.runJournal.listForKey(gateKey())).filter((entry) => entry.kind === 'result');
    expect(results).toHaveLength(1);
  });

  it('returns a typed wait when the opening run read throws before a force stop', async () => {
    const harness = await gatingWithUnreadGate('force');
    const realGet = harness.deps.runRepo.get.bind(harness.deps.runRepo);
    let throwOnGet = true;
    harness.deps.runRepo.get = async (runId) => {
      if (throwOnGet) {
        throw new Error('run store unreadable');
      }
      return realGet(runId);
    };

    expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'facts-inconsistent' });
    throwOnGet = false;

    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'gate',
      key: gateKey(),
      result: 'overtaken',
      reasonCode: 'gate-abandoned-on-stop',
    });
    expect(harness.gateRequests).toHaveLength(0);
    expect(harness.stopRequests).toHaveLength(0);
  });

  it('returns a typed wait when the opening journal read throws before a force stop', async () => {
    const harness = await gatingWithUnreadGate('force');
    const realList = harness.deps.runJournal.listForRun.bind(harness.deps.runJournal);
    const before = await realList(RUN_ID);
    harness.deps.runJournal.listForRun = async () => {
      throw new Error('journal store unreadable');
    };

    expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'facts-inconsistent' });
    expect(harness.gateRequests).toHaveLength(0);
    expect(harness.stopRequests).toHaveLength(0);
    expect(await realList(RUN_ID)).toEqual(before);

    harness.deps.runJournal.listForRun = realList;
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'gate', reasonCode: 'gate-abandoned-on-stop' });
  });

  it('returns a typed wait when the post-notice refresh read throws after a park notice', async () => {
    const harness = await makeHarness(runRecord({
      parked: { reason: 'halted', qualifier: null, parkedFrom: 'gating', questionId: null },
      parkCount: 1,
    }));
    await conduct(harness, 'parked');
    let notices = 0;
    (harness.deps as MutableDeps).parkNotice = {
      recordParkAttention: async () => {
        notices += 1;
        return { outcome: 'recorded' };
      },
      askParkQuestion: async () => ({ outcome: 'refused', reason: 'not-asked' }),
      findParkQuestion: async () => ({ outcome: 'not-found' }),
    };
    const realGet = harness.deps.runRepo.get.bind(harness.deps.runRepo);
    let calls = 0;
    let throwOnRefresh = true;
    harness.deps.runRepo.get = async (runId) => {
      calls += 1;
      if (calls > 1 && throwOnRefresh) {
        throw new Error('run store unreadable');
      }
      return realGet(runId);
    };

    expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'facts-inconsistent' });
    expect(notices).toBe(1);
    throwOnRefresh = false;
    expect(await advance(harness)).not.toEqual({ outcome: 'waiting', reason: 'facts-inconsistent' });
  });

  it('journal append refusal during performAbandonGate returns refused', async () => {
    const harness = await gatingWithUnreadGate('force', true);

    expect(await advance(harness)).toMatchObject({
      outcome: 'refused',
      reason: 'journal-refused',
      journalRefusal: 'stale-fence',
    });

    const results = (await harness.runJournal.listForKey(gateKey())).filter((entry) => entry.kind === 'result');
    expect(results).toHaveLength(0);
    expect(harness.gateRequests).toHaveLength(0);
    expect(harness.stopRequests).toHaveLength(0);
  });

  it('a graceful stop leaves the unread gate intent to its reconcile and writes no abandon result', async () => {
    const harness = await gatingWithUnreadGate('graceful');
    const outcome = await advance(harness);

    expect(outcome).not.toMatchObject({ reasonCode: 'gate-abandoned-on-stop' });
    const entries = await harness.runJournal.listForKey(gateKey());
    expect(entries.some((entry) => entry.kind === 'result' && entry.reasonCode === 'gate-abandoned-on-stop')).toBe(false);
  });
});

/** The parked queue entry the held merge-enqueue result minted, as the queue would store it. */
function parkedMergeQueueEntry(mintedEntryId: string): MergeQueueEntryRecord {
  return {
    version: 1,
    entryId: mintedEntryId,
    repository: { owner: 'org-example', repo: 'repo-example' },
    repoDigest: 'b'.repeat(12),
    pullRequest: 42,
    headOid: COMMIT,
    state: 'parked',
    reason: 'veto-hold',
    attempt: 0,
    notBeforeIso: null,
    enqueuedAtIso: NOW,
    enqueuedBy: 'conductor',
    supersedes: null,
    runId: RUN_ID,
    attemptId: null,
    workOrderId: null,
    tier: 2,
    verifiedHeadOid: null,
    verifiedBy: null,
    policyRevision: null,
    premergeReceiptHeadOid: null,
    veto: null,
    mergeCommitOid: null,
    mergedAtIso: null,
    revision: 1,
  };
}

/** A minted queue entry id distinct from the harness ULID counter's ids. */
const MINTED_ENTRY_ID = '01HZ0000000000000000000009';

async function heldMergeEntryHarness(): Promise<{
  harness: Harness;
  enqueueKey: string;
  mintedEntryId: string;
  listMergeEntriesCalls: unknown[];
  dropMergeEntryCalls: unknown[];
  /** How many reads of the run's journal came before the first read of the queue; null before one. */
  runReadsBeforeQueue: () => number | null;
  /** Make the n-th read of the run's journal from now on throw; null repairs the journal. */
  failRunRead: (nth: number | null) => void;
}> {
  const built = laneRunMergeEnqueueKey(RUN_ID, 0, HEAD12);
  expect(built.ok).toBe(true);
  if (!built.ok) {
    throw new Error('fixture must build a merge-enqueue key');
  }
  const enqueueKey = built.key;
  const listMergeEntriesCalls: unknown[] = [];
  const dropMergeEntryCalls: unknown[] = [];
  let runReads = 0;
  let readsBeforeQueue: number | null = null;
  let failingRead: number | null = null;
  const harness = await makeHarness(runRecord({ prNumber: 42 }), false, (deps) => {
    deps.forgeRepository = { owner: 'org-example', repo: 'repo-example' };
    deps.mergeQueue = {
      listMergeEntries: async (query) => {
        listMergeEntriesCalls.push(query);
        readsBeforeQueue ??= runReads;
        return [parkedMergeQueueEntry(MINTED_ENTRY_ID)];
      },
      dropMergeEntry: async (command) => {
        dropMergeEntryCalls.push(command);
        return { outcome: 'dropped', entries: [], record: parkedMergeQueueEntry(MINTED_ENTRY_ID) };
      },
    };
    const real = deps.runJournal;
    deps.runJournal = Object.assign(Object.create(real) as LaneRunJournalAdapter, {
      listForRun: async (runId: string) => {
        runReads += 1;
        if (runReads === failingRead) {
          throw new Error('journal unreadable');
        }
        return real.listForRun(runId);
      },
    });
  });
  await conduct(harness, 'merging');
  await harness.runJournal.append(laneRunIntentEntry(harness.deps.newUlid(), RUN_ID, enqueueKey, MINTED_ENTRY_ID, NOW));
  await harness.runJournal.append(
    laneRunResultEntry(harness.deps.newUlid(), RUN_ID, enqueueKey, 'completed', 'merge-held', NOW, 'veto-hold'),
  );
  await appendStopIntent(harness, 'force');
  runReads = 0;
  return {
    harness,
    enqueueKey,
    mintedEntryId: MINTED_ENTRY_ID,
    listMergeEntriesCalls,
    dropMergeEntryCalls,
    runReadsBeforeQueue: () => readsBeforeQueue,
    failRunRead: (nth) => {
      runReads = 0;
      failingRead = nth;
    },
  };
}

describe('AdvanceLaneRunUseCase force stop with a held merge entry', () => {
  it('force stop with a held merge entry waits without a drop when any journal read before the queue throws, and stops once it reads again', async () => {
    // A readable run counts the journal reads before the queue; the last one finds the hand-off's entry id.
    const readable = await heldMergeEntryHarness();
    expect(await advance(readable.harness)).toEqual({ outcome: 'entered', state: 'stopped' });
    const handOffRead = readable.runReadsBeforeQueue() ?? 0;
    expect(handOffRead).toBeGreaterThan(1);

    for (let nth = 1; nth <= handOffRead; nth += 1) {
      const { harness, mintedEntryId, listMergeEntriesCalls, dropMergeEntryCalls, failRunRead } = await heldMergeEntryHarness();
      failRunRead(nth);

      const reason = nth === handOffRead ? 'merge-train' : 'facts-inconsistent';
      expect(await advance(harness)).toEqual({ outcome: 'waiting', reason });
      expect(listMergeEntriesCalls).toHaveLength(0);
      expect(dropMergeEntryCalls).toHaveLength(0);
      failRunRead(null);
      const entries = await harness.runJournal.listForRun(RUN_ID);
      expect(laneRunJournalState(entries, RUN_ID)).toBe('merging');
      expect(harness.workOrders.get('wo-example-1')).toMatchObject({ state: 'approved' });

      expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'stopped' });
      expect(dropMergeEntryCalls).toMatchObject([{ entryId: mintedEntryId }]);
    }
  });

  it('force stop with a held merge entry drops the parked entry and enters stopped when the journal read succeeds', async () => {
    const { harness, mintedEntryId, dropMergeEntryCalls } = await heldMergeEntryHarness();

    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'stopped' });

    expect(dropMergeEntryCalls).toHaveLength(1);
    expect(dropMergeEntryCalls[0]).toMatchObject({ entryId: mintedEntryId });
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(laneRunJournalState(entries, RUN_ID)).toBe('stopped');
    expect(laneRunJournalPendingIntent(entries, RUN_ID)).toBeNull();
    expect(harness.workOrders.get('wo-example-1')).toMatchObject({ state: 'stopped' });
  });
});
