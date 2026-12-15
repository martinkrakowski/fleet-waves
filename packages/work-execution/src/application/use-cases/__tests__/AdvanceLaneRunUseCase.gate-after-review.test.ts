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
import { buildLaneRunStepKey } from '../../../domain/lane-run-keys.js';
import {
  laneRunConductEntry,
  laneRunIntentEntry,
  laneRunResultEntry,
  laneRunFixRoundGateDriven,
} from '../../../domain/lane-run-step-facts.js';
import { laneRunJournalState } from '../../../domain/lane-run-journal.js';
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

/** `refuseResults` makes the journal refuse every result append, to pin the refusal path. */
async function makeHarness(record: LaneRunRecord, refuseResults = false): Promise<Harness> {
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

function reviewKey(step: 'brief-check' | 'code-review' = 'brief-check'): string {
  const built = buildLaneRunStepKey({
    runId: RUN_ID, round: 0, step, seatIndex: 0, attemptOrdinal: null, head12: HEAD12, retry: null,
  });
  expect(built.ok).toBe(true);
  if (!built.ok) {
    throw new Error('fixture must build a review key');
  }
  return built.key;
}

/** A gating run whose gate intent is unread and whose brief-check has a final result with the given reason. */
async function gatingWithReview(reasonCode: 'review-failed' | 'review-passed' | null): Promise<Harness> {
  const harness = await makeHarness(runRecord());
  await conduct(harness, 'gating');
  await appendGateIntent(harness);
  const key = reviewKey();
  await harness.runJournal.append(laneRunIntentEntry(harness.deps.newUlid(), RUN_ID, key, null, NOW));
  if (reasonCode !== null) {
    const outcome = reasonCode === 'review-failed' ? 'completed' : 'completed';
    await harness.runJournal.append(laneRunResultEntry(harness.deps.newUlid(), RUN_ID, key, outcome, reasonCode, NOW));
  }
  return harness;
}

describe('AdvanceLaneRunUseCase gate after a failed review (GAR1)', () => {
  it('a failed review abandons the pending gate without calling the gate port', async () => {
    const harness = await gatingWithReview('review-failed');

    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'gate',
      key: gateKey(),
      result: 'overtaken',
      reasonCode: 'gate-abandoned-on-review-fail',
    });
    expect(harness.gateRequests).toHaveLength(0);
  });

  it('after a restart two more advances give exactly one fix round and one abandon result', async () => {
    const harness = await gatingWithReview('review-failed');
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', reasonCode: 'gate-abandoned-on-review-fail' });

    // A restart is a fresh use case over the same journal: advance twice more.
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });
    await advance(harness);

    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(laneRunJournalState(entries, RUN_ID)).toBe('fixing');
    const fixingConducts = entries.filter((entry) => entry.kind === 'conduct' && entry.state === 'fixing');
    expect(fixingConducts).toHaveLength(1);
    const gateResults = entries.filter((entry) => entry.kind === 'result' && entry.key === gateKey());
    expect(gateResults).toHaveLength(1);
    expect(gateResults[0]).toMatchObject({ outcome: 'overtaken', reasonCode: 'gate-abandoned-on-review-fail' });
    expect(entries.filter((entry) => entry.kind === 'intent' && entry.key === gateKey())).toHaveLength(1);
    expect(harness.gateRequests).toHaveLength(0);
  });

  it('an ambiguous gate intent with a failed review is abandoned, never retried', async () => {
    const harness = await gatingWithReview('review-failed');
    const amb = await harness.runJournal.append(
      laneRunResultEntry(harness.deps.newUlid(), RUN_ID, gateKey(), 'ambiguous', 'gate-unknown', NOW),
    );
    expect(amb.outcome).toBe('appended');

    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'gate', reasonCode: 'gate-abandoned-on-review-fail' });
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });
    expect(harness.gateRequests).toHaveLength(0);
  });

  it('the fix round after an abandon is review-driven, so a no-commit fix still parks fix-no-progress', async () => {
    const harness = await gatingWithReview('review-failed');
    await advance(harness);
    await advance(harness);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(laneRunFixRoundGateDriven(entries, RUN_ID)).toBe(false);
  });

  it('a gate result arriving late for the abandoned head is refused', async () => {
    const harness = await gatingWithReview('review-failed');
    await advance(harness);

    const late = await harness.runJournal.append(
      laneRunResultEntry(harness.deps.newUlid(), RUN_ID, gateKey(), 'completed', 'gate-passed', LATER),
    );

    expect(late).toEqual({ outcome: 'refused', reason: 'result-after-final', detail: null });
    const results = (await harness.runJournal.listForKey(gateKey())).filter((entry) => entry.kind === 'result');
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ reasonCode: 'gate-abandoned-on-review-fail' });
  });

  it('a pending review keeps polling the gate and journals no abandon', async () => {
    const harness = await gatingWithReview(null);
    const outcome = await advance(harness);

    expect(outcome).not.toMatchObject({ reasonCode: 'gate-abandoned-on-review-fail' });
    const results = (await harness.runJournal.listForKey(gateKey())).filter((entry) => entry.kind === 'result');
    expect(results.some((entry) => entry.reasonCode === 'gate-abandoned-on-review-fail')).toBe(false);
  });

  it('a passed review keeps reconciling the gate and journals no abandon', async () => {
    const harness = await gatingWithReview('review-passed');
    const outcome = await advance(harness);

    expect(outcome).not.toMatchObject({ reasonCode: 'gate-abandoned-on-review-fail' });
    const results = (await harness.runJournal.listForKey(gateKey())).filter((entry) => entry.kind === 'result');
    expect(results.some((entry) => entry.reasonCode === 'gate-abandoned-on-review-fail')).toBe(false);
  });
});
