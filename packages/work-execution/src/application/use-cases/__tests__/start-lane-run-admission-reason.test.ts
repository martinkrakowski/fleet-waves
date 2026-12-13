/**
 * `StartLaneRunUseCase` names why admission refused: the closed `reason` of a `no-capacity`
 * answer is `dependency-pending`, `path-overlap`, or absent. A minimal in-memory harness: the
 * capacity port answers a scripted value, every other port is unused on the no-capacity path.
 */

import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import type { WorkOrderRecord } from '../../../domain/execution-records.js';
import type { PrepareBriefPackageRequest } from '../../ports/in/PrepareBriefPackagePort.in-port.js';
import type { PrepareBriefPackagePort } from '../../ports/in/PrepareBriefPackagePort.in-port.js';
import type { LaneRunStartCapacityPort } from '../../ports/out/LaneRunStartCapacityPort.out-port.js';
import type { AttemptRepositoryPort } from '../../ports/out/AttemptRepositoryPort.out-port.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ConductorHaltAdapter } from '../../../infrastructure/adapters/ConductorHaltAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { CancelPreparedAttemptUseCase } from '../CancelPreparedAttemptUseCase.use-case.js';
import { StartLaneRunUseCase } from '../StartLaneRunUseCase.use-case.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const ATTEMPT_ID = 'attempt-example-1';
const NOW = '2026-10-27T10:00:00.000Z';
const COMMIT = 'a'.repeat(40);

const WORK_ORDER: WorkOrderRecord = {
  id: 'wo-example-1',
  projectId: 'project-example-1',
  taskId: 'task-example-1',
  laneId: 'lane-example-1',
  repository: 'repo-example-1',
  baseCommit: COMMIT,
  ownedPaths: ['packages/example/src'],
  policyRevision: 'policy-example-1',
  prerequisiteWorkOrderIds: [],
  state: 'approved',
  revision: 1,
  createdAtIso: NOW,
  updatedAtIso: NOW,
};

const BRIEF: PrepareBriefPackageRequest = {
  workOrderId: 'wo-example-1',
  projectId: 'project-example-1',
  taskId: 'task-example-1',
  laneId: 'lane-example-1',
  repository: 'repo-example-1',
  baseCommit: COMMIT,
  policyRevision: 'policy-example-1',
  modelAssignment: { model: 'model-example-1', variant: 'default', fallbackModel: 'model-example-2', seatTool: 'opencode' },
  seatPlan: {
    version: 1,
    'first-pass': [{ id: 'fp-1', model: 'model-example-1', tool: 'opencode' }],
    fix: [{ id: 'fx-1', model: 'model-example-1', tool: 'opencode' }],
    review: [],
  },
  independentReviewer: 'reviewer-model-example-1',
  ownedPaths: ['packages/example/src'],
  permissions: [],
  acceptanceChecks: [],
  allowedPathPrefixes: ['packages/example/src'],
  acceptanceSpec: { commitRequired: true, diffCheck: true, commands: [{ argv: ['node', '--eval', 'process.exit(0)'] }] },
  stepLimit: 40,
  timeLimitSeconds: 2700,
  resourceBounds: {},
  expectedArtifacts: [],
  ownerDecisionReferences: [],
  contextDecisions: [],
  prNotes: {
    hardToUndo: 'The conductor opens the PR and merges it automatically',
    assumptions: 'The base branch is main and CI passes',
    challengeThis: 'That the merge train is safe without a reviewer on the final diff',
  },
};

function start(answer: unknown, guard: ((value: unknown) => boolean) | null = types.isProxy) {
  const attemptStore = new AttemptRepositoryAdapter();
  const attemptRepo: AttemptRepositoryPort = {
    saveAttempt: (record) => attemptStore.saveAttempt(record),
    findAttemptById: (id) => attemptStore.findAttemptById(id),
    listAttemptsByWorkOrder: (id) => attemptStore.listAttemptsByWorkOrder(id),
    listAllAttempts: () => attemptStore.listAllAttempts(),
  };
  const executionJournal = new ExecutionJournalAdapter();
  const runStore = new LaneRunRepositoryAdapter();
  const capacity: LaneRunStartCapacityPort = {
    hostServesProject: () => ({ serves: true }),
    reserveFirst: async () => answer as Awaited<ReturnType<LaneRunStartCapacityPort['reserveFirst']>>,
  };
  const prepareBrief = {
    prepareBriefPackage: async () => {
      throw new Error('not used');
    },
    previewBriefPackage: async () => {
      throw new Error('not used');
    },
  } as unknown as PrepareBriefPackagePort;
  const useCase = new StartLaneRunUseCase({
    workOrderRepo: { findWorkOrderById: async () => WORK_ORDER },
    profileRead: {
      readProjectProfile: async () => ({
        projectId: 'project-example-1',
        status: 'active' as const,
        repository: 'repo-example-1',
        clones: { 'lane-example': { path: '/tmp/fleet-example/clone', worktreeRoot: '/tmp/fleet-example/wt' } },
        gateProcedures: [],
        revision: 1,
      }),
    },
    halt: new ConductorHaltAdapter(),
    capacity,
    executionJournal,
    workspace: {
      prepareLaneWorktree: async () => ({ outcome: 'prepared' as const }),
      resolveBaseTip: async () => ({ outcome: 'resolved' as const, tip: COMMIT }),
    },
    prepareBrief,
    attemptRepo,
    runRepo: {
      get: (id: string) => runStore.get(id),
      list: () => runStore.list(),
      create: (record) => runStore.create(record),
    },
    runJournal: new LaneRunJournalAdapter({ verifyFence: async () => null }),
    cancelPreparedAttempt: new CancelPreparedAttemptUseCase({ attemptRepo, journal: executionJournal }),
    computeDigest: () => 'd'.repeat(64),
    isProxy: (guard ?? undefined) as (value: unknown) => boolean,
  });
  return useCase.startLaneRun({
    runId: RUN_ID,
    attemptId: ATTEMPT_ID,
    tier: 2 as const,
    runPolicyRevision: 'policy-example-1',
    brief: BRIEF,
    nowIso: NOW,
  });
}

const OVERLAP = { kind: 'run', id: 'run-01JB0000000000000000000001', path: 'packages/example/src' };

describe('StartLaneRunUseCase admission reason', () => {
  it('forwards reason dependency-pending and blockedBy.pendingDependencies from reserveFirst', async () => {
    const blockedBy = { runIds: [], attemptIds: [], pendingDependencies: ['wo-prereq-1'] };
    expect(await start({ outcome: 'no-capacity', reason: 'dependency-pending', blockedBy })).toEqual({
      outcome: 'no-capacity',
      reason: 'dependency-pending',
      blockedBy,
    });
  });

  it('derives reason path-overlap when reserveFirst answers no-capacity with non-empty overlaps and no reason', async () => {
    const blockedBy = { runIds: [OVERLAP.id], attemptIds: [], overlaps: [OVERLAP] };
    expect(await start({ outcome: 'no-capacity', blockedBy })).toEqual({
      outcome: 'no-capacity',
      reason: 'path-overlap',
      blockedBy,
    });
  });

  it('omits reason for an unrecognised reason string, empty overlaps, a sparse overlaps array and no blockedBy', async () => {
    const sparse = new Array<unknown>(2);
    sparse[0] = OVERLAP;
    const cases: readonly unknown[] = [
      { outcome: 'no-capacity', reason: 'something-else', blockedBy: { runIds: [], attemptIds: [], overlaps: [] } },
      { outcome: 'no-capacity', reason: 7 },
      { outcome: 'no-capacity', blockedBy: { runIds: [], attemptIds: [], overlaps: sparse } },
      { outcome: 'no-capacity', blockedBy: { runIds: [], attemptIds: [], overlaps: 'x' } },
      { outcome: 'no-capacity' },
    ];
    for (const answer of cases) {
      const result = await start(answer);
      expect(result.outcome).toBe('no-capacity');
      expect(Object.prototype.hasOwnProperty.call(result, 'reason'), JSON.stringify(answer)).toBe(false);
    }
  });

  it('never invokes a throwing getter on reserved.reason or reserved.blockedBy', async () => {
    let calls = 0;
    const hostile: Record<string, unknown> = { outcome: 'no-capacity' };
    for (const key of ['reason', 'blockedBy']) {
      Object.defineProperty(hostile, key, {
        enumerable: true,
        get() {
          calls += 1;
          throw new Error('getter ran');
        },
      });
    }
    expect(await start(hostile)).toEqual({ outcome: 'no-capacity' });
    expect(calls).toBe(0);
  });

  it('does not read an accessor overlaps field on blockedBy', async () => {
    let calls = 0;
    const blockedBy: Record<string, unknown> = { runIds: [], attemptIds: [] };
    Object.defineProperty(blockedBy, 'overlaps', {
      enumerable: true,
      get() {
        calls += 1;
        return [OVERLAP];
      },
    });
    const result = await start({ outcome: 'no-capacity', blockedBy });
    expect(calls).toBe(0);
    expect(Object.prototype.hasOwnProperty.call(result, 'reason')).toBe(false);
  });

  it('refuses a Proxy blockedBy or overlaps array before any trap runs', async () => {
    let traps = 0;
    const handler: ProxyHandler<object> = {
      get() { traps += 1; throw new Error('trap'); },
      getOwnPropertyDescriptor() { traps += 1; throw new Error('trap'); },
      getPrototypeOf() { traps += 1; throw new Error('trap'); },
      has() { traps += 1; throw new Error('trap'); },
      ownKeys() { traps += 1; throw new Error('trap'); },
    };
    const answers: readonly unknown[] = [
      { outcome: 'no-capacity', blockedBy: new Proxy({ runIds: [], attemptIds: [], overlaps: [OVERLAP] }, handler) },
      { outcome: 'no-capacity', blockedBy: { runIds: [], attemptIds: [], overlaps: new Proxy([OVERLAP], handler) } },
    ];
    for (const answer of answers) {
      let result: Awaited<ReturnType<typeof start>> | undefined;
      try {
        result = await start(answer);
      } catch {
        result = undefined;
      }
      expect(traps).toBe(0);
      if (result !== undefined) {
        expect(Object.prototype.hasOwnProperty.call(result, 'reason')).toBe(false);
      }
    }
  });

  it('refuses every capacity answer field when the isProxy dependency is missing at run time', async () => {
    const blockedBy = { runIds: [OVERLAP.id], attemptIds: [], overlaps: [OVERLAP] };
    expect(await start({ outcome: 'no-capacity', reason: 'dependency-pending', blockedBy }, null)).toEqual({
      outcome: 'no-capacity',
    });
  });
});
