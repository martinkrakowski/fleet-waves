/**
 * The lane link of a pull request when an `open-pr` intent is settled by
 * reading the forge. Every store is in-memory; no forge, no subprocess, no
 * network.
 */

import { describe, expect, it } from 'vitest';

import type { AttemptRecord, WorkOrderRecord } from '../../../domain/execution-records.js';
import { LaneRun } from '../../../domain/entities/LaneRun.js';
import { buildLaneRunStepKey } from '../../../domain/lane-run-keys.js';
import { laneRunConductEntry, laneRunIntentEntry, laneRunResultEntry } from '../../../domain/lane-run-step-facts.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import type { PullRequestSnapshot } from '../../ports/out/ForgeReadPort.out-port.js';
import type { ReadPullRequestResult } from '../../ports/out/ForgeReadPort.out-port.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { LanePlanRepositoryAdapter } from '../../../infrastructure/adapters/LanePlanRepositoryAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { AdvanceLaneRunUseCase } from '../AdvanceLaneRunUseCase.use-case.js';
import type { AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';
import { reconcilePrPush } from '../advance-lane-run/merge.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-10-27T10:00:00.000Z';
const LATER = '2026-10-27T10:01:00.000Z';
const LEASE_UNTIL = '2026-10-27T10:05:00.000Z';
const HOLDER = 'driver';
const COMMIT = 'a'.repeat(40);
const HEAD12 = 'a'.repeat(12);
const WORK_ORDER_ID = 'wo-example-1';
const REPOSITORY = 'example-owner/example-repo';
const NUMBER = 7;

function stepKey(step: 'accept' | 'open-pr' | 'push'): string {
  const built = buildLaneRunStepKey({
    runId: RUN_ID,
    round: 0,
    step,
    seatIndex: 0,
    attemptOrdinal: null,
    retry: null,
    head12: HEAD12,
  });
  if (!built.ok) {
    throw new Error('fixture must be a valid step key');
  }
  return built.key;
}

function runRecord(prNumber: number | null): LaneRunRecord {
  const result = LaneRun.create({
    version: 1,
    runId: RUN_ID,
    workOrderId: WORK_ORDER_ID,
    tier: 2,
    seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null },
    round: 0,
    attemptIds: ['attempt-example-1'],
    prNumber,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: 'policy-example-1',
  });
  if (!result.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  return result.value.toRecord();
}

const ATTEMPT: AttemptRecord = {
  id: 'attempt-example-1',
  workOrderId: WORK_ORDER_ID,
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
  artifacts: { headCommit: COMMIT, commitsSinceBase: [COMMIT], collectedArtifactPaths: [], notes: 'present' },
  stopReason: 'none',
  createdAtIso: NOW,
  updatedAtIso: NOW,
};

function workOrder(repository: string): WorkOrderRecord {
  return {
    id: WORK_ORDER_ID,
    projectId: 'project-example',
    taskId: 'task-example-1',
    laneId: 'lane-example',
    repository,
    baseCommit: COMMIT,
    ownedPaths: ['src/example.ts'],
    policyRevision: 'policy-example-1',
    prerequisiteWorkOrderIds: [],
    state: 'ready-to-merge',
    revision: 1,
    createdAtIso: NOW,
    updatedAtIso: NOW,
    risk: 'standard',
  };
}

function found(overrides: Partial<PullRequestSnapshot> = {}): ReadPullRequestResult {
  return {
    outcome: 'found',
    pullRequest: {
      number: NUMBER,
      state: 'open',
      mergeState: 'clean',
      headSha: COMMIT,
      headRef: 'wt-example-1',
      isCrossRepository: false,
      headRepositoryOwner: 'example-owner',
      baseRef: 'main',
      mergedAtIso: null,
      closedAtIso: null,
      mergeCommitSha: null,
      ...overrides,
    },
  };
}

interface Options {
  readonly read?: ReadPullRequestResult | 'throw';
  readonly workOrder?: WorkOrderRecord | null;
  readonly forgeRepository?: { readonly owner: string; readonly repo: string } | null;
  readonly lanePlanRepo?: LanePlanRepositoryAdapter | null;
  readonly wireWorkOrderRepo?: boolean;
  readonly prNumber?: number | null;
}

async function makeHarness(options: Options = {}) {
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attemptRepo = new AttemptRepositoryAdapter();
  const lanePlanRepo = options.lanePlanRepo === undefined ? new LanePlanRepositoryAdapter() : options.lanePlanRepo;
  const forgeWrites: unknown[] = [];
  let ulid = 0;
  const newUlid = () => '01JB00000000000000000000' + String(ulid++).padStart(2, '0');

  const record = runRecord(options.prNumber ?? null);
  await runRepo.create(record);
  await runRepo.acquireLease(RUN_ID, { holderId: HOLDER, observedFence: 0, leaseUntilIso: LEASE_UNTIL, nowIso: NOW });
  await attemptRepo.saveAttempt(ATTEMPT);
  await runJournal.append(laneRunConductEntry(newUlid(), RUN_ID, 'opening-pr', NOW));
  await runJournal.append(laneRunIntentEntry(newUlid(), RUN_ID, stepKey('accept'), null, NOW));
  await runJournal.append(laneRunResultEntry(newUlid(), RUN_ID, stepKey('accept'), 'completed', 'accepted', NOW));
  await runJournal.append(laneRunIntentEntry(newUlid(), RUN_ID, stepKey('open-pr'), null, NOW));

  const order = options.workOrder === undefined ? workOrder(REPOSITORY) : options.workOrder;
  const forgeRepository =
    options.forgeRepository === undefined ? { owner: 'example-owner', repo: 'example-repo' } : options.forgeRepository;
  const read = options.read ?? found();

  const deps: AdvanceLaneRunDependencies = {
    runRepo,
    runJournal,
    attemptRepo,
    executionJournal: new ExecutionJournalAdapter(),
    artifactPort: {
      readBriefManifest: async () => null,
      readBriefFile: async () => null,
      verifyArtifactManifest: async () => ({ outcome: 'missing' }) as never,
    } as unknown as AdvanceLaneRunDependencies['artifactPort'],
    reconcileAttempt: {
      reconcileAttempt: async () => ({ outcome: 'not-found' }) as never,
    },
    admission: { admit: async () => ({ outcome: 'admitted' }) },
    newUlid,
    executeForgeAction: {
      executeAuthorizedForgeAction: async (request) => {
        forgeWrites.push(request);
        return { outcome: 'refused', reason: 'not-used' };
      },
    },
    forgeRead: {
      readPullRequest: async () => {
        if (read === 'throw') {
          throw new Error('forge read unavailable');
        }
        return read;
      },
      isConfigured: () => true,
      listOpenPullRequestsByBase: async () => ({ outcome: 'unavailable' as const, reason: 'not-used' }),
    },
    ...(options.wireWorkOrderRepo === false ? {} : { workOrderRepo: { findWorkOrderById: async () => order } }),
    ...(lanePlanRepo === null ? {} : { lanePlanRepo }),
    ...(forgeRepository === null ? {} : { forgeRepository }),
  };

  return {
    deps,
    runRepo,
    forgeWrites,
    links: async () => (lanePlanRepo === null ? [] : lanePlanRepo.listPullRequestLinks()),
    conflicts: async () => (lanePlanRepo === null ? [] : lanePlanRepo.listPullRequestLinkConflicts()),
    advance: () =>
      new AdvanceLaneRunUseCase(deps).advanceLaneRun({
        runId: RUN_ID,
        lease: { holderId: HOLDER, fence: 1 },
        halted: false,
        nowIso: LATER,
      }),
  };
}

function reconciled() {
  return { outcome: 'acted', step: 'open-pr', key: stepKey('open-pr'), result: 'reconciled', reasonCode: 'pr-opened' };
}

const LINK = {
  version: 1,
  repository: REPOSITORY,
  number: NUMBER,
  projectId: 'project-example',
  planId: null,
  laneId: 'lane-example',
  source: 'fleet-forge-action',
  linkedAtIso: LATER,
};

describe('lane link on the open-pr reconcile', () => {
  it('records the lane link when open-pr is reconciled', async () => {
    for (const prNumber of [null, NUMBER]) {
      const harness = await makeHarness({ prNumber });
      expect(await harness.advance()).toEqual(reconciled());
      expect(await harness.links()).toEqual([LINK]);
      expect((await harness.runRepo.get(RUN_ID))?.prNumber).toBe(NUMBER);
      expect(harness.forgeWrites).toEqual([]);
    }
  });

  it('records the link of a pull request that was merged at the head', async () => {
    const harness = await makeHarness({ read: found({ state: 'merged', mergedAtIso: NOW, mergeCommitSha: 'd'.repeat(40) }) });
    expect(await harness.advance()).toEqual(reconciled());
    expect(await harness.links()).toEqual([LINK]);
  });

  it('records no link unless the pull request is open or merged at the head and on the base of the run', async () => {
    const reads: readonly (ReadPullRequestResult | 'throw')[] = [
      found({ headSha: 'b'.repeat(40) }),
      found({ state: 'closed' }),
      found({ baseRef: 'chain/other' }),
      found({ isCrossRepository: true }),
      { outcome: 'not-found' },
      { outcome: 'unavailable', reason: 'not readable' },
      'throw',
    ];
    for (const read of reads) {
      const harness = await makeHarness({ read });
      expect(await harness.advance()).toMatchObject({ outcome: 'acted', step: 'open-pr' });
      expect(await harness.links()).toEqual([]);
    }
  });

  it('saves a conflict and keeps the first link', async () => {
    const lanePlanRepo = new LanePlanRepositoryAdapter();
    const first = { ...LINK, version: 1 as const, laneId: 'lane-other', source: 'cli' as const, linkedAtIso: NOW };
    await lanePlanRepo.savePullRequestLink(first);
    const harness = await makeHarness({ lanePlanRepo });
    expect(await harness.advance()).toEqual(reconciled());
    expect(await harness.links()).toEqual([first]);
    expect(await harness.conflicts()).toEqual([
      {
        schemaVersion: 1,
        repository: REPOSITORY,
        number: NUMBER,
        linkedLane: { projectId: 'project-example', planId: null, laneId: 'lane-other' },
        refusedLane: { projectId: 'project-example', planId: null, laneId: 'lane-example' },
        recordedAtIso: LATER,
      },
    ]);
  });

  it('invents no link for an unknown repository', async () => {
    for (const order of [null, workOrder('repo-example')]) {
      const harness = await makeHarness({ workOrder: order });
      expect(await harness.advance()).toEqual(reconciled());
      expect(await harness.links()).toEqual([]);
    }
  });

  it('records no link when the work order names another repository', async () => {
    for (const options of [{ workOrder: workOrder('example-owner/other-repo') }, { forgeRepository: null }]) {
      const harness = await makeHarness(options);
      expect(await harness.advance()).toEqual(reconciled());
      expect(await harness.links()).toEqual([]);
    }
    const otherCase = await makeHarness({ workOrder: workOrder('Example-Owner/Example-Repo') });
    expect(await otherCase.advance()).toEqual(reconciled());
    expect(await otherCase.links()).toEqual([LINK]);
  });

  it('records no link when a push is reconciled', async () => {
    const harness = await makeHarness();
    const key = stepKey('push');
    await harness.deps.runJournal.append(laneRunIntentEntry(harness.deps.newUlid(), RUN_ID, key, null, NOW));
    const record = await harness.runRepo.get(RUN_ID);
    const result = await reconcilePrPush(
      { deps: harness.deps },
      record!,
      { latestAttempt: ATTEMPT, facts: { headSha: COMMIT } } as never,
      { kind: 'reconcile', step: 'push', key } as never,
      { runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, halted: false, nowIso: LATER },
    );
    expect(result).toEqual({ outcome: 'acted', step: 'push', key, result: 'reconciled', reasonCode: 'pushed' });
    expect(await harness.links()).toEqual([]);
  });

  it('keeps the reconcile result when the link cannot be saved', async () => {
    const lanePlanRepo = new LanePlanRepositoryAdapter();
    let saves = 0;
    lanePlanRepo.savePullRequestLink = async () => {
      saves += 1;
      throw new Error('link store unavailable');
    };
    const harness = await makeHarness({ lanePlanRepo });
    expect(await harness.advance()).toEqual(reconciled());
    expect(saves).toBe(1);
    expect(harness.forgeWrites).toEqual([]);
  });

  it('reconciles as before without a lane plan store or a work order store', async () => {
    for (const options of [{ lanePlanRepo: null }, { wireWorkOrderRepo: false }]) {
      const harness = await makeHarness(options);
      expect(await harness.advance()).toEqual(reconciled());
      expect(await harness.links()).toEqual([]);
      expect((await harness.runRepo.get(RUN_ID))?.prNumber).toBe(NUMBER);
    }
  });
});
