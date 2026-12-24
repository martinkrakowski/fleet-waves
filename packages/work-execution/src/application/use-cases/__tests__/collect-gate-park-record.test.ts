/**
 * A review started beside the gate may save the run record while the gate runs.
 * The gate step goes on with the record as it is after the reviews. Every store
 * is in-memory; no runner, no subprocess, no network.
 */

import { describe, expect, it } from 'vitest';
import { types } from 'node:util';

import type { AttemptRecord, CollectedAttemptArtifacts, WorkOrderRecord } from '../../../domain/execution-records.js';
import { LaneRun } from '../../../domain/entities/LaneRun.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { buildLaneRunStepKey } from '../../../domain/lane-run-keys.js';
import { laneRunConductEntry } from '../../../domain/lane-run-step-facts.js';
import type { ReviewRequest, ReviewRequestResult } from '../../ports/out/ReviewRequestPort.out-port.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';
import { AdvanceLaneRunUseCase } from '../AdvanceLaneRunUseCase.use-case.js';
import type { AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-10-27T10:00:00.000Z';
const LATER = '2026-10-27T10:01:00.000Z';
const HOLDER = 'driver';
const COMMIT = 'a'.repeat(40);
const PROSE = '# brief\n';
const MANIFEST = JSON.stringify({
  stepLimit: 100, timeLimitSeconds: 2700, expectedArtifacts: [], acceptanceChecks: ['command 1'],
});

const ARTIFACTS: CollectedAttemptArtifacts = {
  headCommit: COMMIT, commitsSinceBase: [COMMIT], collectedArtifactPaths: [], notes: 'present',
};

const WORK_ORDER: WorkOrderRecord = {
  id: 'wo-example-1', projectId: 'project-example-1', taskId: 'task-example-1', laneId: 'lane-example-1',
  repository: 'repo-example-1', baseCommit: COMMIT, ownedPaths: ['src'], policyRevision: 'policy-example-1',
  prerequisiteWorkOrderIds: [], state: 'approved', revision: 1, createdAtIso: NOW, updatedAtIso: NOW,
};

const ATTEMPT: AttemptRecord = {
  id: 'attempt-example-1',
  workOrderId: 'wo-example-1',
  kind: 'initial',
  fixNumber: 0,
  priorAttemptId: null,
  worktreePath: '/tmp/opencode/wo-example-1/wt-example-1',
  baseCommit: COMMIT,
  state: 'collected',
  outcome: null,
  briefDigest: simpleDeterministicHexDigest(PROSE + '\n' + MANIFEST),
  briefPackagePath: '.lane/brief-package',
  sessionId: 'session-example-1',
  completionReceipt: {
    attemptId: 'attempt-example-1', sessionId: 'session-example-1', endedAtIso: NOW,
    authoritative: true, exitStatus: 0, stoppedByRequest: false,
  },
  artifacts: ARTIFACTS,
  runner: {
    kind: 'opencode', remotePort: 4166, host: 'lane-alias-example', hostName: 'lane-host-example',
    agent: null, model: 'model-example-1', variant: null,
  },
  seatPlan: {
    version: 1,
    'first-pass': [{ id: 'fp-1', model: 'model-example-1', tool: 'opencode' }],
    fix: [{ id: 'fx-1', model: 'model-example-1', tool: 'opencode' }],
    review: [{ id: 'rv-1', model: 'reviewer-example-1', tool: 'opencode' }],
  },
  seatSelection: {
    role: 'first-pass', seatIndex: 0, seatId: 'fp-1', model: 'model-example-1', tool: 'opencode',
    variant: null, agent: null,
  },
  stopReason: 'none',
  createdAtIso: NOW,
  updatedAtIso: NOW,
};

function runRecord(): LaneRunRecord {
  const result = LaneRun.create({
    version: 1, runId: RUN_ID, workOrderId: 'wo-example-1', tier: 2, seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null }, round: 0, attemptIds: [ATTEMPT.id],
    prNumber: null, parked: null, parkCount: 0, lease: null, revision: 1, runPolicyRevision: 'policy-example-1',
  });
  if (!result.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  return result.value.toRecord();
}

function gateKey(): string {
  const built = buildLaneRunStepKey({
    runId: RUN_ID, round: 0, step: 'gate', seatIndex: 0, attemptOrdinal: null, head12: 'a'.repeat(12), retry: null,
  });
  if (!built.ok) {
    throw new Error('fixture must build a gate key');
  }
  return built.key;
}

/** A gating run whose reviewer is busy and whose first gate command is missing. */
async function makeHarness() {
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attemptRepo = new AttemptRepositoryAdapter();
  const reviewRequests: ReviewRequest[] = [];
  let next = 0;
  const deps: AdvanceLaneRunDependencies = {
    runRepo,
    runJournal,
    attemptRepo,
    executionJournal: new ExecutionJournalAdapter(),
    isProxy: types.isProxy,
    artifactPort: {
      readBriefManifest: async () => MANIFEST,
      readBriefFile: async () => PROSE,
      verifyArtifactManifest: async () => ({ outcome: 'sealed' }) as never,
    },
    reconcileAttempt: { reconcileAttempt: async () => ({ outcome: 'active' }) as never },
    admission: { admit: async () => ({ outcome: 'admitted' }) },
    workOrderRepo: { findWorkOrderById: async () => WORK_ORDER },
    newUlid: () => {
      const id = '01JB00000000000000000000' + String(next).padStart(2, '0');
      next += 1;
      return id;
    },
    evaluateAttemptGate: {
      evaluateAttemptGate: async () => ({
        verdict: 'failed',
        reason: 'gate failed',
        results: [{ name: 'command 1: step 1', kind: 'command', verdict: 'fail', exitCode: 127, durationMs: 1, detail: 'exit 127' }],
      }),
    },
    reviewAssessment: { openReviewAssessment: async () => ({ outcome: 'open' }) },
    sameModelFamily: (left: string, right: string) => left === right,
    reviewRequest: {
      requestReview: async (request: ReviewRequest): Promise<ReviewRequestResult> => {
        reviewRequests.push(request);
        return { outcome: 'no-receipt', reason: 'review-unavailable', detail: 'seat-busy' };
      },
      findReviewReceipt: async () => ({ outcome: 'not-found' }),
      findLatestReceiptOfKind: async () => ({ outcome: 'not-found' }),
    },
  };
  expect((await runRepo.create(runRecord())).outcome).toBe('saved');
  const lease = { holderId: HOLDER, observedFence: 0, leaseUntilIso: '2026-10-27T10:05:00.000Z', nowIso: NOW };
  expect((await runRepo.acquireLease(RUN_ID, lease)).outcome).toBe('saved');
  await attemptRepo.saveAttempt(ATTEMPT);
  const conducted = await runJournal.append(laneRunConductEntry(deps.newUlid(), RUN_ID, 'gating', NOW));
  expect(conducted.outcome).toBe('appended');
  return { runRepo, runJournal, deps, reviewRequests };
}

type Harness = Awaited<ReturnType<typeof makeHarness>>;

function advance(deps: AdvanceLaneRunDependencies) {
  return new AdvanceLaneRunUseCase(deps).advanceLaneRun({
    runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, halted: false, nowIso: LATER,
  });
}

/** Dependencies whose second and later record reads answer through `later`. */
function laterReads(harness: Harness, later: (record: LaneRunRecord) => LaneRunRecord | null): AdvanceLaneRunDependencies {
  let reads = 0;
  const runRepo = Object.create(harness.runRepo) as LaneRunRepositoryAdapter;
  runRepo.get = async (runId: string) => {
    const record = await harness.runRepo.get(runId);
    reads += 1;
    return reads === 1 || record === null ? record : later(record);
  };
  return { ...harness.deps, runRepo };
}

async function gateResults(harness: Harness) {
  const entries = await harness.runJournal.listForRun(RUN_ID);
  return entries.filter((entry) => entry.kind === 'result' && entry.key === gateKey());
}

async function expectRefusedBeforeJournal(harness: Harness, deps: AdvanceLaneRunDependencies): Promise<void> {
  expect(await advance(deps)).toEqual({ outcome: 'refused', reason: 'save-refused' });
  expect(await gateResults(harness)).toEqual([]);
  expect((await harness.runRepo.get(RUN_ID))?.parked).toBeNull();
}

describe('the gate park after a review started beside the gate', () => {
  it('a busy review beside the gate does not stop the park for a missing tool', async () => {
    const harness = await makeHarness();
    expect(await advance(harness.deps)).toEqual({ outcome: 'parked', reason: 'gate-infrastructure', qualifier: null });
    expect(harness.reviewRequests).toHaveLength(1);
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.parked).toMatchObject({ reason: 'gate-infrastructure', parkedFrom: 'gating' });
    expect(record?.parkCount).toBe(1);
    expect(await gateResults(harness)).toEqual([
      expect.objectContaining({ reasonCode: 'gate-failed', detail: 'command-not-found' }),
    ]);
  });

  it('a record that cannot be read again stops the step before the journal', async () => {
    const gone = await makeHarness();
    await expectRefusedBeforeJournal(gone, laterReads(gone, () => null));
    const unreadable = await makeHarness();
    await expectRefusedBeforeJournal(unreadable, laterReads(unreadable, () => {
      throw new Error('read failed');
    }));
  });

  it('a run parked since the gate intent stops the step before the journal', async () => {
    const harness = await makeHarness();
    const parked: LaneRunRecord['parked'] = {
      reason: 'owner-merge', qualifier: null, parkedFrom: 'gating', questionId: null,
    };
    await expectRefusedBeforeJournal(harness, laterReads(harness, (record) => ({ ...record, parked })));
  });

  it('a run with another round stops the step before the journal', async () => {
    const harness = await makeHarness();
    await expectRefusedBeforeJournal(harness, laterReads(harness, (record) => ({ ...record, round: record.round + 1 })));
  });

  it('a run with another state stops the step before the journal', async () => {
    const harness = await makeHarness();
    const request = harness.deps.reviewRequest!;
    const deps: AdvanceLaneRunDependencies = {
      ...harness.deps,
      reviewRequest: {
        ...request,
        requestReview: async (asked: ReviewRequest) => {
          await harness.runJournal.append(laneRunConductEntry(harness.deps.newUlid(), RUN_ID, 'collecting', LATER));
          return request.requestReview(asked);
        },
      },
    };
    await expectRefusedBeforeJournal(harness, deps);
  });
});
