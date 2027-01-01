import { SeatBarUnreadableError } from '../free-seat-eligibility.js';
import { budgetRestingResolver } from '../budget-preference.js';
/**
 * Unit tests for K7-5b: `StartLaneRunUseCase` (reserve → worktree → brief →
 * attempt → run, in the owner's order) and its crash-and-refusal table. A
 * recording `LaneRunStartCapacityPort` fake saves a held reservation in the
 * in-memory execution journal; every store is in-memory; no runner, no
 * subprocess, no network. Test 7 proves the driver's first step is dispatch
 * against a fake-acting `AdvanceLaneRunUseCase`.
 */

import { types } from 'node:util';
import { crashedStartNoticeSummary } from '../../../domain/start-incomplete-fact.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import type { AttemptRecord, WorkOrderRecord } from '../../../domain/execution-records.js';
import { CI_PARITY_GATE_ARGV } from '../../../domain/ci-gate-parity.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { laneRunJournalState } from '../../../domain/lane-run-journal.js';
import { ATTEMPT_STATES } from '../../../domain/value-objects/AttemptState.vo.js';
import type { AttemptStateValue } from '../../../domain/value-objects/AttemptState.vo.js';
import type { PrepareBriefPackagePort, PrepareBriefPackageRequest } from '../../ports/in/PrepareBriefPackagePort.in-port.js';
import type {
  PrepareLaneWorktreeRequest,
  PrepareLaneWorktreeResult,
  ResolveBaseTipRequest,
  ResolveBaseTipResult,
} from '../../ports/out/WorkspacePort.out-port.js';
import type { LaneRepositoryPort } from '../../ports/out/LaneRepositoryPort.out-port.js';
import type { BriefAuthoringPort } from '../../ports/out/BriefAuthoringPort.out-port.js';
import type { AttemptArtifactPort } from '../../ports/out/AttemptArtifactPort.out-port.js';
import type { WorkspacePort } from '../../ports/out/WorkspacePort.out-port.js';
import type { PrepareBriefPackageUseCaseRequest } from '../PrepareBriefPackageUseCase.use-case.js';
import { PrepareBriefPackageUseCase, simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';
import type {
  LaneRunFirstReservationRequest,
  LaneRunFirstReservationResult,
  LaneRunStartCapacityPort,
} from '../../ports/out/LaneRunStartCapacityPort.out-port.js';
import type { AttemptRepositoryPort } from '../../ports/out/AttemptRepositoryPort.out-port.js';
import type { DispatchAttemptPort } from '../../ports/in/DispatchAttemptPort.in-port.js';
import type { AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';
import { AdvanceLaneRunUseCase } from '../AdvanceLaneRunUseCase.use-case.js';
import { CancelPreparedAttemptUseCase } from '../CancelPreparedAttemptUseCase.use-case.js';
import { BRIEF_PACKAGE_MAX_MANIFEST_BYTES, computeBriefPackageDigest } from '../../../domain/value-objects/BriefPackage.vo.js';
import { startBriefRefusal, StartLaneRunUseCase } from '../StartLaneRunUseCase.use-case.js';
import type { StartLaneRunDependencies } from '../StartLaneRunUseCase.use-case.js';
import { SeatPlan } from '../../../domain/value-objects/SeatPlan.vo.js';
import { selectSeat } from '../../../domain/seat-selection.js';
import { ReapOrphanReservationsUseCase } from '../ReapOrphanReservationsUseCase.use-case.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ConductorHaltAdapter } from '../../../infrastructure/adapters/ConductorHaltAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import type { ConductorHaltPort } from '../../ports/out/ConductorHaltPort.out-port.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const ATTEMPT_ID = 'attempt-example-1';
const NOW = '2026-10-27T10:00:00.000Z';
const LATER = '2026-10-27T10:01:00.000Z';
const LEASE_UNTIL = '2026-10-27T10:05:00.000Z';
const COMMIT = 'a'.repeat(40);
// SEC-5b-2: the frozen brief the harness serves, and the digest that verifies it.
const BRIEF_PROSE = '# Task\n\nExample lane brief.\n';
const FROZEN_MANIFEST_JSON = JSON.stringify({ stepLimit: 100, timeLimitSeconds: 2700, expectedArtifacts: [] });
const DIGEST = simpleDeterministicHexDigest(BRIEF_PROSE + '\n' + FROZEN_MANIFEST_JSON);
const HOST_NAME = 'lane-example';
const WORKTREE_ROOT = '/tmp/fleet-example/wt';
const WORKTREE_PATH = WORKTREE_ROOT + '/example0000000000000000000000000001';

const SEAT_PLAN = {
  version: 1 as const,
  'first-pass': [{ id: 'fp-1', model: 'model-example-1', tool: 'opencode' }],
  fix: [{ id: 'fx-1', model: 'model-example-1', tool: 'opencode' }],
  review: [],
};

function storedWorkOrder(overrides: Partial<WorkOrderRecord> = {}): WorkOrderRecord {
  return {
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
    ...overrides,
  };
}

function briefFixture(overrides: Partial<PrepareBriefPackageRequest> = {}): PrepareBriefPackageRequest {
  return {
    workOrderId: 'wo-example-1',
    projectId: 'project-example-1',
    taskId: 'task-example-1',
    laneId: 'lane-example-1',
    repository: 'repo-example-1',
    baseCommit: COMMIT,
    policyRevision: 'policy-example-1',
    modelAssignment: {
      model: 'model-example-1',
      variant: 'default',
      fallbackModel: 'model-example-2',
      seatTool: 'opencode',
    },
    seatPlan: SEAT_PLAN,
    independentReviewer: 'reviewer-model-example-1',
    ownedPaths: ['packages/example/src'],
    permissions: [],
    acceptanceChecks: [],
    // RB4: the static pre-reserve brief check replays prepare's request-only
    // refusals, so the fixture carries a valid prefix list the way a real
    // conducted request does.
    allowedPathPrefixes: ['packages/example/src'],
    acceptanceSpec: {
      commitRequired: true,
      diffCheck: true,
      commands: [{ argv: ['node', '--eval', 'process.exit(0)'] }],
    },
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
    ...overrides,
  };
}

/**
 * The ports the real prepare needs. A brief whose expected artifacts are malformed is refused before any of them is
 * reached, so each one refuses the call rather than answering it.
 */
const PREPARE_PORTS: {
  readonly briefAuthoring: BriefAuthoringPort;
  readonly artifactPort: AttemptArtifactPort;
} = {
  briefAuthoring: {
    async authorBrief() {
      throw new Error('a refused list must not author a brief');
    },
  },
  artifactPort: {
    async verifyIgnoredPaths() {
      throw new Error('a refused list must not read a path');
    },
    async placeFrozenBrief() {
      throw new Error('a refused list must not place a brief');
    },
    async collectCompletedAttemptArtifacts() {
      throw new Error('a refused list must not collect artifacts');
    },
  },
};

function requestFixture(overrides: Record<string, unknown> = {}) {
  return {
    runId: RUN_ID,
    attemptId: ATTEMPT_ID,
    tier: 2 as const,
    runPolicyRevision: 'policy-example-1',
    brief: briefFixture(),
    nowIso: NOW,
    ...overrides,
  };
}

/** The answers of the lane repository port; null throws. */
const LANES: {
  readonly read: Awaited<ReturnType<LaneRepositoryPort['readLaneFolder']>> | null;
  readonly create: Awaited<ReturnType<LaneRepositoryPort['createLaneRepository']>> | null;
} = {
  read: { outcome: 'missing' },
  create: { outcome: 'created' },
};

interface HarnessOptions {
  /** Absent leaves the start without a port that makes lane repositories. */
  readonly laneRepositoryPort?: typeof LANES;
  readonly workOrder?: WorkOrderRecord | null;
  readonly profileStatus?: 'active' | 'retired';
  readonly withProfile?: boolean;
  readonly profileRepository?: string;
  /** The conductor's halt port; defaults to a fresh in-memory ConductorHaltAdapter. */
  readonly halt?: ConductorHaltPort;
  /** A close of the work order landing right after the run record is written. */
  readonly closeOrderAfterRunCreate?: boolean;
  /** The run store saves the record but answers a refusal, as after a crash between write and answer. */
  readonly createRefusesAfterSaving?: boolean;
  /** The run journal offers no append, so the run cannot be marked stopped. */
  readonly withoutRunStop?: boolean;
  /** The cancel of the prepared attempt answers a refusal, as when a concurrent transition moved it. */
  readonly cancelRefuses?: boolean;
  /** First-pass seat rotation wiring; absent leaves the start unwired for it. */
  readonly firstPassRotation?: StartLaneRunDependencies['firstPassRotation'];
  /** CB17: the free seat ids the project may not use. */
  readonly freeSeatBar?: StartLaneRunDependencies['freeSeatBar'];
  readonly budgetResting?: StartLaneRunDependencies['budgetResting'];
  readonly turnedOffSeats?: StartLaneRunDependencies['turnedOffSeats'];
  readonly seatCatalog?: StartLaneRunDependencies['seatCatalog'];
  readonly baseBranchCi?: StartLaneRunDependencies['baseBranchCi'];
  readonly reviewFixRounds?: StartLaneRunDependencies['reviewFixRounds'];
  readonly laneRepository?: StartLaneRunDependencies['laneRepository'];
  /** The `Fix-rounds:` line the prepared brief carried. */
  readonly briefFixRounds?: 1 | 2;
  /** CB33: a persisted capacity journal in this state directory. */
  readonly stateDir?: string;
}

function makeHarness(options: HarnessOptions = {}) {
  /** The write steps in the order the start reached them (a step that throws is logged too). */
  const stepLog: string[] = [];
  const workOrders = new Map<string, WorkOrderRecord>();
  if (options.workOrder !== null) {
    const order = options.workOrder ?? storedWorkOrder();
    workOrders.set(order.id, order);
  }
  const workOrderRepo = {
    findWorkOrderById: async (workOrderId: string) => workOrders.get(workOrderId) ?? null,
  };
  const profile = {
    projectId: 'project-example-1',
    status: options.profileStatus ?? ('active' as const),
    repository: options.profileRepository ?? 'repo-example-1',
    clones: { [HOST_NAME]: { path: '/tmp/fleet-example/clone', worktreeRoot: WORKTREE_ROOT } },
    gateProcedures: [],
    revision: 1,
  };
  const profileRead = {
    readProjectProfile: async () => (options.withProfile === false ? null : profile),
  };

  const attemptRepoStore = new AttemptRepositoryAdapter();
  let failSaveAttemptOnce = false;
  const attemptRepo: AttemptRepositoryPort = {
    saveAttempt: async (record) => {
      stepLog.push('attempt');
      if (failSaveAttemptOnce) {
        failSaveAttemptOnce = false;
        throw new Error('example attempt save failure');
      }
      return attemptRepoStore.saveAttempt(record);
    },
    findAttemptById: (attemptId) => attemptRepoStore.findAttemptById(attemptId),
    listAttemptsByWorkOrder: (workOrderId) => attemptRepoStore.listAttemptsByWorkOrder(workOrderId),
    listAllAttempts: () => attemptRepoStore.listAllAttempts(),
  };

  const executionJournal = options.stateDir === undefined ? new ExecutionJournalAdapter() : new ExecutionJournalAdapter({ stateDir: options.stateDir });
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });

  const runRepoStore = new LaneRunRepositoryAdapter();
  let failCreateRunOnce = false;
  const runRepo = {
    get: (runId: string) => runRepoStore.get(runId),
    list: () => runRepoStore.list(),
    create: async (record: LaneRunRecord) => {
      stepLog.push('run');
      if (failCreateRunOnce) {
        failCreateRunOnce = false;
        throw new Error('example run create failure');
      }
      const saved = await runRepoStore.create(record);
      if (options.closeOrderAfterRunCreate === true) {
        const current = workOrders.get(record.workOrderId);
        if (current !== undefined) workOrders.set(current.id, { ...current, state: 'merged' });
      }
      return options.createRefusesAfterSaving === true ? { outcome: 'refused' as const, reason: 'run-exists' as const } : saved;
    },
    acquireLease: (runId: string, request: Parameters<LaneRunRepositoryAdapter['acquireLease']>[1]) =>
      runRepoStore.acquireLease(runId, request),
  };

  const capacityCalls: LaneRunFirstReservationRequest[] = [];
  const hostServesCalls: Array<{ hostName: string; heldSlotIndex?: number; project: { projectId: string; platform: boolean; cloneHosts: readonly string[] } }> = [];
  let hostServesAnswer: { serves: true } | { serves: false; detail: string } = { serves: true };
  let capacityAnswer: LaneRunFirstReservationResult | null = null;
  const capacity: LaneRunStartCapacityPort = {
    hostServesProject(hostName, project, heldSlotIndex) {
      hostServesCalls.push({ hostName, project, ...(heldSlotIndex === undefined ? {} : { heldSlotIndex }) });
      return hostServesAnswer;
    },
    async reserveFirst(request) {
      stepLog.push('reserve');
      capacityCalls.push(request);
      const answer =
        capacityAnswer ?? {
          outcome: 'reserved' as const,
          hostName: HOST_NAME,
          hostKind: 'opencode' as const,
          worktreePath: WORKTREE_PATH,
          transport: 'local' as const,
          sshAlias: null,
          port: 41001,
        };
      if (answer.outcome === 'reserved') {
        await executionJournal.saveCapacityReservation({
          id: 'res-example-' + String(capacityCalls.length),
          attemptId: request.attemptId,
          hostId: answer.hostName,
          slotIndex: 0,
          held: true,
          seatTool: request.seatTool,
          hostName: answer.hostName,
          hostKind: answer.hostKind,
          transport: answer.transport,
          sshAlias: answer.sshAlias,
          port: answer.port,
          worktreePath: answer.worktreePath,
          reservedAtIso: request.nowIso,
          releasedAtIso: null,
        });
      }
      return answer;
    },
  };

  const worktreeCalls: PrepareLaneWorktreeRequest[] = [];
  let worktreeAnswers: PrepareLaneWorktreeResult[] = [];
  const resolveTipCalls: ResolveBaseTipRequest[] = [];
  let resolveTipAnswer: ResolveBaseTipResult | null = null;
  const workspace: Pick<WorkspacePort, 'prepareLaneWorktree' | 'resolveBaseTip'> = {
    prepareLaneWorktree: async (request) => {
      stepLog.push('worktree');
      worktreeCalls.push(request);
      if (worktreeAnswers.length > 0) {
        return worktreeAnswers.shift() as PrepareLaneWorktreeResult;
      }
      return worktreeCalls.length > 1 ? { outcome: 'already-prepared' } : { outcome: 'prepared' };
    },
    resolveBaseTip: async (request) => {
      resolveTipCalls.push(request);
      return resolveTipAnswer ?? { outcome: 'resolved', tip: COMMIT };
    },
  };

  const briefCalls: PrepareBriefPackageUseCaseRequest[] = [];
  type BriefAnswer =
    | 'prepared'
    | 'rejected'
    | { readonly outcome: 'rejected'; readonly reason: string; readonly reasonClass?: 'acceptance-spec-shell' };
  let briefAnswers: BriefAnswer[] = [];
  const prepareBrief: PrepareBriefPackagePort = {
    async prepareBriefPackage(request) {
      stepLog.push('brief');
      briefCalls.push(request);
      const answer = briefAnswers.length > 0 ? (briefAnswers.shift() as BriefAnswer) : 'prepared';
      const placed = request as PrepareBriefPackageUseCaseRequest;
      if (answer === 'prepared') {
        return {
          outcome: 'prepared' as const,
          prepared: {
            attemptId: placed.attemptId ?? ATTEMPT_ID,
            briefDigest: DIGEST,
            prosePath: (placed.worktreePath ?? WORKTREE_PATH) + '/.lane/brief.md',
            manifestPath: (placed.worktreePath ?? WORKTREE_PATH) + '/.lane/brief-manifest.json',
            selectedKnowledgeVersions: [],
            ...(options.briefFixRounds === undefined ? {} : { fixRoundLimit: options.briefFixRounds }),
          },
        };
      }
      if (answer === 'rejected') {
        return { outcome: 'rejected' as const, reason: 'example brief rejection' };
      }
      return {
        outcome: 'rejected' as const,
        reason: answer.reason,
        ...(answer.reasonClass !== undefined ? { reasonClass: answer.reasonClass } : {}),
      };
    },
    async previewBriefPackage() {
      throw new Error('not used in this test');
    },
  };

  const realCancel = new CancelPreparedAttemptUseCase({ attemptRepo, journal: executionJournal });
  const cancelPreparedAttempt: CancelPreparedAttemptUseCase | Pick<CancelPreparedAttemptUseCase, 'cancelPreparedAttempt'> =
    options.cancelRefuses === true
      ? { cancelPreparedAttempt: async () => ({ outcome: 'refused' as const, reason: 'not-prepared' as never }) }
      : realCancel;

  const halt = options.halt ?? new ConductorHaltAdapter();

  const useCase = new StartLaneRunUseCase({
    workOrderRepo,
    profileRead,
    halt,
    capacity,
    executionJournal,
    workspace,
    prepareBrief,
    attemptRepo,
    runRepo,
    runJournal: options.withoutRunStop === true ? { listForRun: (id: string) => runJournal.listForRun(id), listForRuns: (ids: readonly string[]) => runJournal.listForRuns!(ids) } : runJournal,
    newEntryId: () => '01JB0000000000000000000099',
    cancelPreparedAttempt,
    computeDigest: (content) => DIGEST.slice(0, 8) + String(content.length).padStart(56, '0'),
    isProxy: types.isProxy,
    ...(options.reviewFixRounds === undefined ? {} : { reviewFixRounds: options.reviewFixRounds }),
    get laneRepository() { return options.laneRepository; },
    ...(options.laneRepositoryPort === undefined ? {} : {
      laneRepositoryPort: {
        readLaneFolder: async () => options.laneRepositoryPort!.read ?? Promise.reject(new Error('read')),
        createLaneRepository: async () => {
          stepLog.push('lane-repository');
          return options.laneRepositoryPort!.create ?? Promise.reject(new Error('create'));
        },
      },
    }),
    ...(options.firstPassRotation === undefined ? {} : { firstPassRotation: options.firstPassRotation }),
    ...(options.freeSeatBar === undefined ? {} : { freeSeatBar: options.freeSeatBar }),
    ...(options.budgetResting === undefined ? {} : { budgetResting: options.budgetResting }),
    ...(options.turnedOffSeats === undefined ? {} : { turnedOffSeats: options.turnedOffSeats }),
    ...(options.seatCatalog === undefined ? {} : { seatCatalog: options.seatCatalog }),
    ...(options.baseBranchCi === undefined ? {} : { baseBranchCi: options.baseBranchCi }),
  });

  return {
    useCase,
    stepLog,
    attemptRepoStore,
    executionJournal,
    halt,
    runRepoStore,
    runRepo,
    runJournal,
    capacityCalls,
    hostServesCalls,
    setHostServesAnswer: (answer: { serves: true } | { serves: false; detail: string }) => {
      hostServesAnswer = answer;
    },
    setCapacityAnswer: (answer: LaneRunFirstReservationResult | null) => {
      capacityAnswer = answer;
    },
    setWorkOrder: (order: WorkOrderRecord) => {
      workOrders.set(order.id, order);
    },
    worktreeCalls,
    setWorktreeAnswers: (answers: PrepareLaneWorktreeResult[]) => {
      worktreeAnswers = answers;
    },
    resolveTipCalls,
    setResolveTipAnswer: (answer: ResolveBaseTipResult | null) => {
      resolveTipAnswer = answer;
    },
    briefCalls,
    setBriefAnswers: (answers: BriefAnswer[]) => {
      briefAnswers = answers;
    },
    failNextAttemptSave: () => {
      failSaveAttemptOnce = true;
    },
    failNextRunCreate: () => {
      failCreateRunOnce = true;
    },
  };
}

function makeUlidMinter(): () => string {
  let next = 0;
  return () => {
    const id = '01JB00000000000000000000' + String(next).padStart(2, '0');
    next += 1;
    return id;
  };
}

async function heldFor(journal: ExecutionJournalAdapter, attemptId: string): Promise<boolean> {
  return (await journal.listActiveReservations()).some(
    (reservation) => reservation.attemptId === attemptId && reservation.held,
  );
}

/** RP1c: a stored baseBranch that is not main or chain/<name> is refused, never coerced to main. */
const UNSUPPORTED_STORED_BASE_BRANCHES: readonly unknown[] = [
  'staging',
  'Main',
  'main ',
  'chain/',
  'chain/Bad',
  'chain/a--b',
  '',
  42,
  true,
  null,
  ['main'],
  { name: 'main' },
  `chain/${'a'.repeat(100_000)}`,
];

describe('StartLaneRunUseCase stored baseBranch (RP1c)', () => {
  it('refuses every unsupported stored baseBranch with unsupported-base-branch and touches no reservation, tip, worktree, brief, attempt or run', async () => {
    for (const stored of UNSUPPORTED_STORED_BASE_BRANCHES) {
      const harness = makeHarness({ workOrder: storedWorkOrder({ baseBranch: stored as string }) });
      const release = vi.spyOn(harness.executionJournal, 'releaseCapacityReservation');
      const create = vi.spyOn(harness.runRepo, 'create');
      const result = await harness.useCase.startLaneRun(requestFixture());

      expect(result).toEqual({ outcome: 'refused', reason: 'unsupported-base-branch' });
      expect(harness.capacityCalls).toHaveLength(0);
      expect(harness.resolveTipCalls).toHaveLength(0);
      expect(harness.worktreeCalls).toHaveLength(0);
      expect(harness.briefCalls).toHaveLength(0);
      expect(create).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();
      expect(await harness.attemptRepoStore.findAttemptById(ATTEMPT_ID)).toBeNull();
      expect(await harness.runRepoStore.get(RUN_ID)).toBeNull();
    }
  });

  it('refuses an own accessor baseBranch without invoking it and reads an inherited baseBranch as absent (main)', async () => {
    let invoked = 0;
    const accessorOrder = storedWorkOrder();
    Object.defineProperty(accessorOrder, 'baseBranch', {
      enumerable: true,
      configurable: true,
      get() {
        invoked += 1;
        return 'main';
      },
    });
    const refused = makeHarness({ workOrder: accessorOrder });
    expect(await refused.useCase.startLaneRun(requestFixture())).toEqual({
      outcome: 'refused',
      reason: 'unsupported-base-branch',
    });
    expect(invoked).toBe(0);
    expect(refused.capacityCalls).toHaveLength(0);

    const inherited = Object.assign(Object.create({ baseBranch: 'staging' }) as object, storedWorkOrder()) as WorkOrderRecord;
    const started = makeHarness({ workOrder: inherited });
    expect((await started.useCase.startLaneRun(requestFixture())).outcome).toBe('started');
    expect(started.resolveTipCalls.map((call) => call.baseBranch)).toEqual(['main']);
  });

  it('starts an absent, undefined or explicit main baseBranch on main and records main on the run', async () => {
    const absent = storedWorkOrder();
    const undefinedBase = { ...storedWorkOrder(), baseBranch: undefined } as unknown as WorkOrderRecord;
    for (const order of [absent, undefinedBase, storedWorkOrder({ baseBranch: 'main' })]) {
      const harness = makeHarness({ workOrder: order });
      const create = vi.spyOn(harness.runRepo, 'create');
      expect((await harness.useCase.startLaneRun(requestFixture())).outcome).toBe('started');
      expect(harness.resolveTipCalls.map((call) => call.baseBranch)).toEqual(['main']);
      expect(create).toHaveBeenCalledWith(expect.objectContaining({ baseBranch: 'main' }));
    }
  });

  it('keeps a chain/<name> stored baseBranch: the tip is resolved on it and the run records it', async () => {
    const harness = makeHarness({ workOrder: storedWorkOrder({ baseBranch: 'chain/example-1' }) });
    const create = vi.spyOn(harness.runRepo, 'create');
    expect((await harness.useCase.startLaneRun(requestFixture())).outcome).toBe('started');
    expect(harness.resolveTipCalls.map((call) => call.baseBranch)).toEqual(['chain/example-1']);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ baseBranch: 'chain/example-1' }));
  });
});

describe('StartLaneRunUseCase fix rounds', () => {
  const limitOf = async (tier: 1 | 2, options: HarnessOptions) => {
    const harness = makeHarness(options);
    await harness.useCase.startLaneRun(requestFixture({ tier }));
    const run = await harness.runRepo.get(RUN_ID);
    expect(run).not.toBeNull();
    return Object.hasOwn(run!, 'fixRoundLimit') ? run!.fixRoundLimit : 'absent';
  };
  const setting = { tier1: 2, tier2: 1 };

  it('records the setting of the run tier, and nothing at the default', async () => {
    expect(await limitOf(2, { reviewFixRounds: setting })).toBe(1);
    expect(await limitOf(1, { reviewFixRounds: setting })).toBe('absent');
    expect(await limitOf(2, {})).toBe('absent');
  });

  it('lets the brief override the setting in both directions', async () => {
    expect(await limitOf(2, { reviewFixRounds: setting, briefFixRounds: 2 })).toBe('absent');
    expect(await limitOf(1, { reviewFixRounds: setting, briefFixRounds: 1 })).toBe(1);
  });
});

describe('StartLaneRunUseCase', () => {
  it('test 1: a fresh start runs reserve, worktree, brief, attempt, run in order and ends started', async () => {
    const harness = makeHarness();
    const result = await harness.useCase.startLaneRun(requestFixture());

    expect(result).toEqual({
      outcome: 'started',
      runId: RUN_ID,
      attemptId: ATTEMPT_ID,
      hostName: HOST_NAME,
      worktreePath: WORKTREE_PATH,
    });
    expect(harness.capacityCalls).toHaveLength(1);
    expect(harness.capacityCalls[0]).toEqual({
      attemptId: ATTEMPT_ID,
      workOrderId: 'wo-example-1',
      seatTool: 'opencode',
      project: { projectId: 'project-example-1', platform: false, cloneHosts: [HOST_NAME] },
      nowIso: NOW,
    });
    expect(harness.worktreeCalls).toHaveLength(1);
    expect(harness.worktreeCalls[0]).toMatchObject({
      clonePath: '/tmp/fleet-example/clone',
      worktreePath: WORKTREE_PATH,
      branch: 'fleet/' + RUN_ID,
      baseCommit: COMMIT,
      recordedHost: {
        kind: 'opencode',
        hostName: HOST_NAME,
        remotePort: 41001,
        host: null,
        agent: null,
        model: null,
        variant: null,
      },
    });
    expect(harness.briefCalls).toHaveLength(1);
    expect(harness.briefCalls[0]).toMatchObject({
      attemptId: ATTEMPT_ID,
      worktreePath: WORKTREE_PATH,
      recordedHost: {
        kind: 'opencode',
        hostName: HOST_NAME,
        remotePort: 41001,
        host: null,
        agent: null,
        model: null,
        variant: null,
      },
    });

    const attempt = await harness.attemptRepoStore.findAttemptById(ATTEMPT_ID);
    expect(attempt).not.toBeNull();
    expect(attempt).toMatchObject({
      id: ATTEMPT_ID,
      workOrderId: 'wo-example-1',
      kind: 'initial',
      fixNumber: 0,
      state: 'intent-recorded',
      worktreePath: WORKTREE_PATH,
      briefDigest: DIGEST,
      briefPackagePath: WORKTREE_PATH + '/.lane/brief.md',
      seatSelection: expect.objectContaining({ role: 'first-pass', seatIndex: 0, seatId: 'fp-1' }),
      reviewerSeat: null,
    });
    // KF-10: the first attempt carries its reserved host as `runner`, so the
    // first dispatch reads the frozen manifest through that host.
    expect(attempt?.runner).toEqual({
      kind: 'opencode',
      hostName: HOST_NAME,
      host: null,
      remotePort: 41001,
      agent: null,
      model: null,
      variant: null,
    });
    const run = await harness.runRepoStore.get(RUN_ID);
    expect(run).not.toBeNull();
    expect(run).toMatchObject({
      runId: RUN_ID,
      workOrderId: 'wo-example-1',
      attemptIds: [ATTEMPT_ID],
      revision: 1,
      lease: null,
      round: 0,
    });
    // The run record names the worktree branch start gave the workspace (KF-5a).
    expect(run?.branchName).toBe(`fleet/${RUN_ID}`);
    expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(true);
  });

  it('gives the start up when the work order was closed while the run record was being written', async () => {
    const harness = makeHarness({ closeOrderAfterRunCreate: true });
    expect(await harness.useCase.startLaneRun(requestFixture())).toEqual({
      outcome: 'refused',
      reason: 'work-order-not-open',
    });
    // The slot is released, the attempt is cancelled, and the run reads stopped, so nothing dispatches it.
    expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(false);
    expect((await harness.attemptRepoStore.findAttemptById(ATTEMPT_ID))?.state).not.toBe('intent-recorded');
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(laneRunJournalState(entries, RUN_ID)).toBe('stopped');
  });

  it('fails closed when the cancel is refused: slot still held, run not stopped, start recorded incomplete', async () => {
    const harness = makeHarness({ closeOrderAfterRunCreate: true, cancelRefuses: true });
    expect(await harness.useCase.startLaneRun(requestFixture())).toMatchObject({
      outcome: 'incomplete', runId: RUN_ID, attemptId: ATTEMPT_ID, step: 'run',
    });
    expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(true);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries.some((entry) => entry.kind === 'conduct' && entry.state === 'stopped')).toBe(false);
    expect(laneRunJournalState(entries, RUN_ID)).not.toBe('stopped');
  });

  it('records the start incomplete, naming the run, when the run cannot be marked stopped', async () => {
    const harness = makeHarness({ closeOrderAfterRunCreate: true, withoutRunStop: true });
    expect(await harness.useCase.startLaneRun(requestFixture())).toMatchObject({
      outcome: 'incomplete', runId: RUN_ID, step: 'run',
    });
    expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(false);
  });

  it('gives the start up on the path where the run record already exists too', async () => {
    const harness = makeHarness({ closeOrderAfterRunCreate: true, createRefusesAfterSaving: true });
    expect(await harness.useCase.startLaneRun(requestFixture())).toEqual({
      outcome: 'refused',
      reason: 'work-order-not-open',
    });
    expect(laneRunJournalState(await harness.runJournal.listForRun(RUN_ID), RUN_ID)).toBe('stopped');
  });

  it('test 2: every step-0 refusal writes nothing and calls no fake', async () => {
    const badRun = await makeHarness().useCase.startLaneRun(requestFixture({ runId: 'not-a-run-id' }));
    expect(badRun).toEqual({ outcome: 'refused', reason: 'invalid-request' });

    const missingOrder = makeHarness({ workOrder: null });
    expect(await missingOrder.useCase.startLaneRun(requestFixture())).toEqual({
      outcome: 'refused',
      reason: 'work-order-missing',
    });
    expect(missingOrder.capacityCalls).toHaveLength(0);

    const closedOrder = makeHarness({ workOrder: storedWorkOrder({ state: 'merged' }) });
    expect(await closedOrder.useCase.startLaneRun(requestFixture())).toEqual({
      outcome: 'refused',
      reason: 'work-order-not-open',
    });

    const busyOrder = makeHarness();
    const otherRun = await busyOrder.runRepoStore.create({
      version: 1,
      runId: 'run-01JB0000000000000000000001',
      workOrderId: 'wo-example-1',
      tier: 2,
      seatPlanRef: DIGEST,
      cursors: { 'first-pass': null, fix: null, review: null },
      round: 0,
      attemptIds: ['attempt-example-9'],
      prNumber: null,
      parked: null,
      parkCount: 0,
      lease: null,
      revision: 1,
      runPolicyRevision: 'policy-example-1',
    });
    expect(otherRun.outcome).toBe('saved');
    expect(await busyOrder.useCase.startLaneRun(requestFixture())).toEqual({
      outcome: 'refused',
      reason: 'run-active-for-work-order',
    });

    const retiredProject = makeHarness({ profileStatus: 'retired' });
    expect(await retiredProject.useCase.startLaneRun(requestFixture())).toEqual({
      outcome: 'refused',
      reason: 'project-not-active',
    });
    const absentProject = makeHarness({ withProfile: false });
    expect(await absentProject.useCase.startLaneRun(requestFixture())).toEqual({
      outcome: 'refused',
      reason: 'project-not-active',
    });

    const noPlan = makeHarness();
    expect(
      await noPlan.useCase.startLaneRun(requestFixture({ brief: briefFixture({ seatPlan: undefined }) })),
    ).toEqual({ outcome: 'refused', reason: 'no-seat-plan' });
    const badPlan = makeHarness();
    expect(
      await badPlan.useCase.startLaneRun(
        requestFixture({ brief: briefFixture({ seatPlan: { ...SEAT_PLAN, extra: true } as unknown as PrepareBriefPackageRequest['seatPlan'] }) }),
      ),
    ).toEqual({ outcome: 'refused', reason: 'no-seat-plan' });

    const noSpec = makeHarness();
    expect(
      await noSpec.useCase.startLaneRun(requestFixture({ brief: briefFixture({ acceptanceSpec: undefined }) })),
    ).toEqual({ outcome: 'refused', reason: 'no-acceptance-spec' });

    const blockedSeatPlan = {
      version: 1 as const,
      'first-pass': [{ id: 'fp-1', model: 'model-example-1', tool: 'opencode', on: ['rate-limited'] as const }],
      fix: [{ id: 'fx-1', model: 'model-example-1', tool: 'opencode' }],
      review: [],
    };
    const noSeat = makeHarness();
    expect(
      await noSeat.useCase.startLaneRun(requestFixture({ brief: briefFixture({ seatPlan: blockedSeatPlan }) })),
    ).toEqual({ outcome: 'refused', reason: 'no-first-pass-seat' });

    const existingRun = makeHarness();
    const created = await existingRun.runRepoStore.create({
      version: 1,
      runId: RUN_ID,
      workOrderId: 'wo-other-example-1',
      tier: 2,
      seatPlanRef: DIGEST,
      cursors: { 'first-pass': null, fix: null, review: null },
      round: 0,
      attemptIds: ['attempt-example-9'],
      prNumber: null,
      parked: null,
      parkCount: 0,
      lease: null,
      revision: 1,
      runPolicyRevision: 'policy-example-1',
    });
    expect(created.outcome).toBe('saved');
    expect(await existingRun.useCase.startLaneRun(requestFixture())).toEqual({
      outcome: 'refused',
      reason: 'run-exists',
    });

    for (const harness of [
      missingOrder,
      closedOrder,
      busyOrder,
      retiredProject,
      absentProject,
      noPlan,
      badPlan,
      noSpec,
      noSeat,
      existingRun,
    ]) {
      expect(harness.capacityCalls).toHaveLength(0);
      expect(harness.worktreeCalls).toHaveLength(0);
      expect(harness.briefCalls).toHaveLength(0);
      expect(await harness.executionJournal.listActiveReservations()).toEqual([]);
      expect(await harness.attemptRepoStore.listAllAttempts()).toEqual([]);
    }
  });

  it('test 2b: an unreadable work-order state refuses work-order-missing and never reserves', async () => {
    const harness = makeHarness({
      workOrder: storedWorkOrder({
        state: 'not-a-real-state' as unknown as WorkOrderRecord['state'],
      }),
    });
    const result = await harness.useCase.startLaneRun(requestFixture());
    expect(result).toEqual({ outcome: 'refused', reason: 'work-order-missing' });
    expect(harness.capacityCalls).toHaveLength(0);
    expect(harness.worktreeCalls).toHaveLength(0);
    expect(harness.briefCalls).toHaveLength(0);
    expect(await harness.executionJournal.listActiveReservations()).toEqual([]);
    expect(await harness.attemptRepoStore.listAllAttempts()).toEqual([]);
  });

  it('test 2d: a conducted start refuses a brief without frozen PR notes and writes nothing', async () => {
    const harness = makeHarness();
    const result = await harness.useCase.startLaneRun(
      requestFixture({ brief: briefFixture({ prNotes: undefined }) }),
    );
    expect(result).toEqual({ outcome: 'refused', reason: 'pr-notes-missing' });
    expect(harness.capacityCalls).toHaveLength(0);
    expect(harness.worktreeCalls).toHaveLength(0);
    expect(harness.briefCalls).toHaveLength(0);
    expect(await harness.executionJournal.listActiveReservations()).toEqual([]);
    expect(await harness.attemptRepoStore.listAllAttempts()).toEqual([]);
  });

  it('test 3: no capacity reports no-capacity, writes nothing and never calls the worktree', async () => {
    const harness = makeHarness();
    harness.setCapacityAnswer({ outcome: 'no-capacity' });
    const result = await harness.useCase.startLaneRun(requestFixture());
    expect(result).toEqual({ outcome: 'no-capacity' });
    expect(harness.capacityCalls).toHaveLength(1);
    expect(harness.worktreeCalls).toHaveLength(0);
    expect(harness.briefCalls).toHaveLength(0);
    expect(await harness.attemptRepoStore.listAllAttempts()).toEqual([]);
    expect(await harness.runRepoStore.list()).toEqual([]);
    expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(false);
  });

  it('test 3 (extend): the use case forwards a verdict-based no-capacity with its blockers verbatim', async () => {
    const harness = makeHarness();
    harness.setCapacityAnswer({
      outcome: 'no-capacity',
      blockedBy: { runIds: ['run-01JB0000000000000000000001'], attemptIds: [] },
    });
    const result = await harness.useCase.startLaneRun(requestFixture());
    expect(result).toEqual({
      outcome: 'no-capacity',
      blockedBy: { runIds: ['run-01JB0000000000000000000001'], attemptIds: [] },
    });
    expect(harness.capacityCalls).toHaveLength(1);
    expect(harness.worktreeCalls).toHaveLength(0);
    expect(harness.briefCalls).toHaveLength(0);
    expect(await harness.attemptRepoStore.listAllAttempts()).toEqual([]);
    expect(await harness.runRepoStore.list()).toEqual([]);
    expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(false);
  });

  it('test 3e (KF-14b): the start passes the new no-review-route refusal through', async () => {
    const harness = makeHarness();
    harness.setCapacityAnswer({ outcome: 'refused', reason: 'no-review-route' });
    const result = await harness.useCase.startLaneRun(requestFixture());
    expect(result).toEqual({ outcome: 'refused', reason: 'no-review-route' });
    expect(harness.capacityCalls).toHaveLength(1);
    expect(harness.worktreeCalls).toHaveLength(0);
    expect(harness.briefCalls).toHaveLength(0);
    expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(false);
  });

  const saveStaleHeldReservation = (harness: ReturnType<typeof makeHarness>) =>
    harness.executionJournal.saveCapacityReservation({
      id: 'res-example-pre-upgrade',
      attemptId: ATTEMPT_ID,
      hostId: 'host-drained',
      slotIndex: 0,
      held: true,
      seatTool: 'opencode',
      hostName: 'host-drained',
      hostKind: 'opencode',
      transport: 'local',
      sshAlias: null,
      port: 41009,
      worktreePath: '/tmp/fleet-example/drained/worktree',
      reservedAtIso: NOW,
      releasedAtIso: null,
    });

  it('CB33 test 1: a held reservation on a host drained from the project is released and re-reserved on an eligible host', async () => {
    const harness = makeHarness();
    await saveStaleHeldReservation(harness);
    harness.setHostServesAnswer({ serves: false, detail: 'no lane-runner host serves project' });
    const result = await harness.useCase.startLaneRun(requestFixture());
    expect(result).toMatchObject({ outcome: 'started', hostName: HOST_NAME });
    expect(harness.hostServesCalls[0]).toMatchObject({
      hostName: 'host-drained',
      project: { projectId: 'project-example-1', platform: false, cloneHosts: [HOST_NAME] },
    });
    expect(harness.capacityCalls).toHaveLength(1);
    expect(harness.worktreeCalls[0]).toMatchObject({ worktreePath: WORKTREE_PATH });
    const active = await harness.executionJournal.listActiveReservations();
    expect(active.filter((reservation) => reservation.attemptId === ATTEMPT_ID).map((reservation) => reservation.hostName)).toEqual([HOST_NAME]);
  });

  it('CB33 test 2: a held reservation on a drained host with no eligible host is released and refused no-project-host', async () => {
    const harness = makeHarness();
    await saveStaleHeldReservation(harness);
    harness.setHostServesAnswer({ serves: false, detail: 'no lane-runner host serves project' });
    harness.setCapacityAnswer({ outcome: 'refused', reason: 'no-project-host', detail: 'no lane-runner host serves project' });
    const result = await harness.useCase.startLaneRun(requestFixture());
    expect(result).toEqual({
      outcome: 'refused',
      reason: 'no-project-host',
      detail: 'no lane-runner host serves project',
    });
    expect(harness.capacityCalls).toHaveLength(1);
    expect(harness.worktreeCalls).toHaveLength(0);
    expect(harness.briefCalls).toHaveLength(0);
    expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(false);
  });

  it('CB33 test 3: a re-reserve with no free capacity on the eligible hosts waits no-capacity with nothing held', async () => {
    const harness = makeHarness();
    await saveStaleHeldReservation(harness);
    harness.setHostServesAnswer({ serves: false, detail: 'no lane-runner host serves project' });
    harness.setCapacityAnswer({ outcome: 'no-capacity' });
    const result = await harness.useCase.startLaneRun(requestFixture());
    expect(result).toMatchObject({ outcome: 'no-capacity' });
    expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(false);
  });

  it('CB33 test 4: a crash that left the attempt saved on the drained host refuses without holding a new slot', async () => {
    const harness = makeHarness();
    await saveStaleHeldReservation(harness);
    await harness.attemptRepoStore.saveAttempt({
      id: ATTEMPT_ID,
      workOrderId: 'wo-example-1',
      kind: 'initial',
      fixNumber: 0,
      priorAttemptId: null,
      worktreePath: '/tmp/fleet-example/drained/worktree',
      baseCommit: COMMIT,
      state: 'intent-recorded',
      outcome: null,
      briefDigest: DIGEST,
      briefPackagePath: '/tmp/fleet-example/drained/worktree/.lane/brief.md',
      sessionId: null,
      completionReceipt: null,
      artifacts: null,
      seatPlan: SEAT_PLAN,
      seatSelection: { role: 'first-pass', seatIndex: 0, seatId: 'fp-1', model: 'model-example-1', tool: 'opencode', variant: null, agent: null },
      reviewerSeat: null,
      runner: { kind: 'opencode', hostName: 'host-drained', host: null, remotePort: 41009, agent: null, model: null, variant: null },
      createdAtIso: NOW,
      updatedAtIso: NOW,
    } as AttemptRecord);
    harness.setHostServesAnswer({ serves: false, detail: 'drained' });
    const result = await harness.useCase.startLaneRun(requestFixture({ nowIso: LATER }));
    expect(result).toEqual({ outcome: 'refused', reason: 'no-project-host', detail: 'drained' });
    expect(harness.capacityCalls).toHaveLength(0);
    expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(false);
    expect(await harness.runRepoStore.get(RUN_ID)).toBeNull();
    expect(await harness.attemptRepoStore.findAttemptById(ATTEMPT_ID)).toMatchObject({
      worktreePath: '/tmp/fleet-example/drained/worktree',
      runner: { hostName: 'host-drained' },
    });
  });

  const savedAttemptOn = (hostName: string, worktreePath: string) =>
    ({
      id: ATTEMPT_ID,
      workOrderId: 'wo-example-1',
      kind: 'initial',
      fixNumber: 0,
      priorAttemptId: null,
      worktreePath,
      baseCommit: COMMIT,
      state: 'intent-recorded',
      outcome: null,
      briefDigest: DIGEST,
      briefPackagePath: worktreePath + '/.lane/brief.md',
      sessionId: null,
      completionReceipt: null,
      artifacts: null,
      seatPlan: SEAT_PLAN,
      seatSelection: { role: 'first-pass', seatIndex: 0, seatId: 'fp-1', model: 'model-example-1', tool: 'opencode', variant: null, agent: null },
      reviewerSeat: null,
      runner: { kind: 'opencode', hostName, host: null, remotePort: 41009, agent: null, model: null, variant: null },
      createdAtIso: NOW,
      updatedAtIso: NOW,
    }) as AttemptRecord;

  it('CB33 test 8: three consecutive retries against a saved attempt on a drained host refuse, hold nothing and prepare no worktree', async () => {
    const harness = makeHarness();
    await harness.attemptRepoStore.saveAttempt(savedAttemptOn('host-drained', '/tmp/fleet-example/drained/worktree'));
    harness.setHostServesAnswer({ serves: false, detail: 'drained' });
    for (let retry = 0; retry < 3; retry += 1) {
      const result = await harness.useCase.startLaneRun(requestFixture({ nowIso: LATER }));
      expect(result).toEqual({ outcome: 'refused', reason: 'no-project-host', detail: 'drained' });
      expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(false);
    }
    expect(harness.capacityCalls).toHaveLength(0);
    expect(harness.worktreeCalls).toHaveLength(0);
    expect(harness.briefCalls).toHaveLength(0);
  });

  it('a saved attempt that names no host is still never moved: a stale held slot is released and the start refuses', async () => {
    const harness = makeHarness();
    await saveStaleHeldReservation(harness);
    await harness.attemptRepoStore.saveAttempt({ ...savedAttemptOn('unused', '/tmp/fleet-example/drained/worktree'), runner: null });
    harness.setHostServesAnswer({ serves: false, detail: 'drained' });
    expect(await harness.useCase.startLaneRun(requestFixture({ nowIso: LATER }))).toEqual({ outcome: 'refused', reason: 'no-project-host', detail: 'drained' });
    expect(harness.capacityCalls).toHaveLength(0);
    expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(false);
  });

  it('CB33 test 9: a saved attempt that cannot be re-saved (attempt-differs) releases the slot just taken', async () => {
    const harness = makeHarness();
    await harness.attemptRepoStore.saveAttempt(savedAttemptOn(HOST_NAME, '/tmp/fleet-example/other/worktree'));
    const result = await harness.useCase.startLaneRun(requestFixture({ nowIso: LATER }));
    expect(result).toMatchObject({ outcome: 'incomplete', step: 'attempt', reason: 'attempt-differs' });
    expect(harness.capacityCalls).toHaveLength(1);
    expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(false);
  });

  it('CB33 test 6: the held slot is passed to the host check so a reduced lane budget can be detected', async () => {
    const harness = makeHarness();
    await saveStaleHeldReservation(harness);
    await harness.useCase.startLaneRun(requestFixture());
    expect(harness.hostServesCalls[0]).toMatchObject({ hostName: 'host-drained', heldSlotIndex: 0 });
  });

  it('CB33 test 7: the release of a stale reservation survives a restart of the persisted journal', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fleet-cb33-start-'));
    try {
      const harness = makeHarness({ stateDir: dir });
      await saveStaleHeldReservation(harness);
      harness.setHostServesAnswer({ serves: false, detail: 'drained' });
      harness.setCapacityAnswer({ outcome: 'refused', reason: 'no-project-host', detail: 'drained' });
      expect(await harness.useCase.startLaneRun(requestFixture())).toMatchObject({ outcome: 'refused', reason: 'no-project-host' });
      const restarted = new ExecutionJournalAdapter({ stateDir: dir });
      const active = await restarted.listActiveReservations();
      expect(active.filter((entry) => entry.attemptId === ATTEMPT_ID)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('CB2b test 2: a no-project-host refusal from the reserve carries its detail and writes nothing', async () => {
    const harness = makeHarness();
    harness.setCapacityAnswer({ outcome: 'refused', reason: 'no-project-host', detail: 'hosts.<name>.runner.projects example' });
    const result = await harness.useCase.startLaneRun(requestFixture());
    expect(result).toEqual({
      outcome: 'refused',
      reason: 'no-project-host',
      detail: 'hosts.<name>.runner.projects example',
    });
    expect(harness.worktreeCalls).toHaveLength(0);
    expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(false);
  });

  it('test 3b: a held, incomplete reservation is released and reported incomplete reserve, never re-reserved', async () => {    const harness = makeHarness();
    await harness.executionJournal.saveCapacityReservation({
      id: 'res-example-incomplete',
      attemptId: ATTEMPT_ID,
      hostId: HOST_NAME,
      slotIndex: 0,
      held: true,
      seatTool: 'opencode',
      hostName: null,
      hostKind: null,
      transport: 'local',
      sshAlias: null,
      port: null,
      worktreePath: null,
      reservedAtIso: NOW,
      releasedAtIso: null,
    });
    const releaseSpy = vi.spyOn(harness.executionJournal, 'releaseCapacityReservation');
    const result = await harness.useCase.startLaneRun(requestFixture());
    expect(result).toEqual({
      outcome: 'incomplete',
      runId: RUN_ID,
      attemptId: ATTEMPT_ID,
      step: 'reserve',
      reason: 'reservation-incomplete',
    });
    expect(releaseSpy).toHaveBeenCalledTimes(1);
    expect(releaseSpy).toHaveBeenCalledWith(ATTEMPT_ID, NOW);
    expect(harness.capacityCalls).toHaveLength(0);
    expect(harness.worktreeCalls).toHaveLength(0);
    expect(harness.briefCalls).toHaveLength(0);
    expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(false);
  });

  it('test 3c (KF-8): a start on an ssh host records the alias and port and places the brief on that host', async () => {
    const harness = makeHarness();
    harness.setCapacityAnswer({
      outcome: 'reserved',
      hostName: HOST_NAME,
      hostKind: 'opencode',
      worktreePath: WORKTREE_PATH,
      transport: 'ssh',
      sshAlias: 'lane-ssh-example',
      port: 41002,
    });
    const result = await harness.useCase.startLaneRun(requestFixture());

    expect(result).toEqual({
      outcome: 'started',
      runId: RUN_ID,
      attemptId: ATTEMPT_ID,
      hostName: HOST_NAME,
      worktreePath: WORKTREE_PATH,
    });
    expect(harness.worktreeCalls).toHaveLength(1);
    expect(harness.worktreeCalls[0]).toMatchObject({
      clonePath: '/tmp/fleet-example/clone',
      worktreePath: WORKTREE_PATH,
      recordedHost: {
        kind: 'opencode',
        hostName: HOST_NAME,
        remotePort: 41002,
        host: 'lane-ssh-example',
        agent: null,
        model: null,
        variant: null,
      },
    });
    expect(harness.briefCalls).toHaveLength(1);
    expect(harness.briefCalls[0]).toMatchObject({
      attemptId: ATTEMPT_ID,
      worktreePath: WORKTREE_PATH,
      recordedHost: {
        kind: 'opencode',
        hostName: HOST_NAME,
        remotePort: 41002,
        host: 'lane-ssh-example',
        agent: null,
        model: null,
        variant: null,
      },
    });
    const held = (await harness.executionJournal.listActiveReservations()).find(
      (reservation) => reservation.attemptId === ATTEMPT_ID && reservation.held,
    );
    expect(held).toMatchObject({
      transport: 'ssh',
      sshAlias: 'lane-ssh-example',
      port: 41002,
    });
    // KF-10: the attempt stamps the ssh alias as `runner.host`.
    const attempt = await harness.attemptRepoStore.findAttemptById(ATTEMPT_ID);
    expect(attempt?.runner).toEqual({
      kind: 'opencode',
      hostName: HOST_NAME,
      host: 'lane-ssh-example',
      remotePort: 41002,
      agent: null,
      model: null,
      variant: null,
    });
  });

  it('test 3d (KF-8): an agy host records no remote port', async () => {
    const harness = makeHarness();
    harness.setCapacityAnswer({
      outcome: 'reserved',
      hostName: HOST_NAME,
      hostKind: 'agy',
      worktreePath: WORKTREE_PATH,
      transport: 'local',
      sshAlias: null,
      // The agy guard maps any numeric port to a null remote port.
      port: 4166,
    });
    const result = await harness.useCase.startLaneRun(
      requestFixture({
        brief: briefFixture({
          modelAssignment: {
            model: 'model-example-1',
            variant: 'default',
            fallbackModel: 'model-example-2',
            seatTool: 'agy' as const,
          },
          seatPlan: {
            version: 1 as const,
            'first-pass': [{ id: 'fp-1', model: 'model-example-1', tool: 'agy' }],
            fix: [{ id: 'fx-1', model: 'model-example-1', tool: 'agy' }],
            review: [],
          },
          allowedPathPrefixes: ['packages/example/src'],
        }),
      }),
    );

    expect(result).toMatchObject({ outcome: 'started', hostName: HOST_NAME });
    expect(harness.worktreeCalls).toHaveLength(1);
    expect(harness.worktreeCalls[0].recordedHost).toEqual({
      kind: 'agy',
      hostName: HOST_NAME,
      remotePort: null,
      host: null,
      agent: null,
      model: null,
      variant: null,
    });
    expect(harness.briefCalls[0].recordedHost).toEqual(harness.worktreeCalls[0].recordedHost);
    // KF-10: an agy attempt stamps the host with a null remote port.
    const attempt = await harness.attemptRepoStore.findAttemptById(ATTEMPT_ID);
    expect(attempt?.runner).toEqual({
      kind: 'agy',
      hostName: HOST_NAME,
      host: null,
      remotePort: null,
      agent: null,
      model: null,
      variant: null,
    });
  });

  it('test 3e (KF-8): a held ssh reservation without an alias is released and reported incomplete reserve', async () => {
    const harness = makeHarness();
    await harness.executionJournal.saveCapacityReservation({
      id: 'res-example-ssh-no-alias',
      attemptId: ATTEMPT_ID,
      hostId: HOST_NAME,
      slotIndex: 0,
      held: true,
      seatTool: 'opencode',
      hostName: HOST_NAME,
      hostKind: 'opencode',
      transport: 'ssh',
      sshAlias: null,
      port: 41001,
      worktreePath: WORKTREE_PATH,
      reservedAtIso: NOW,
      releasedAtIso: null,
    });
    const releaseSpy = vi.spyOn(harness.executionJournal, 'releaseCapacityReservation');
    const result = await harness.useCase.startLaneRun(requestFixture());
    expect(result).toEqual({
      outcome: 'incomplete',
      runId: RUN_ID,
      attemptId: ATTEMPT_ID,
      step: 'reserve',
      reason: 'reservation-incomplete',
    });
    expect(releaseSpy).toHaveBeenCalledTimes(1);
    expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(false);
  });

  it('test 3j (KF-8): a held legacy reservation with a blank alias and no transport reads as local and starts', async () => {
    const harness = makeHarness();
    await harness.executionJournal.saveCapacityReservation({
      id: 'res-example-legacy-blank-alias',
      attemptId: ATTEMPT_ID,
      hostId: HOST_NAME,
      slotIndex: 0,
      held: true,
      seatTool: 'opencode',
      hostName: HOST_NAME,
      hostKind: 'opencode',
      transport: null,
      sshAlias: '   ',
      port: 41001,
      worktreePath: WORKTREE_PATH,
      reservedAtIso: NOW,
      releasedAtIso: null,
    });
    const releaseSpy = vi.spyOn(harness.executionJournal, 'releaseCapacityReservation');
    await harness.useCase.startLaneRun(requestFixture());
    expect(releaseSpy).not.toHaveBeenCalled();
    expect(harness.worktreeCalls).toHaveLength(1);
    expect(harness.worktreeCalls[0]!.recordedHost).toMatchObject({ host: null, remotePort: 41001, kind: 'opencode' });
  });

  it('test 3f (KF-8): a held opencode reservation without a port is released and reported incomplete reserve', async () => {
    const harness = makeHarness();
    await harness.executionJournal.saveCapacityReservation({
      id: 'res-example-opencode-no-port',
      attemptId: ATTEMPT_ID,
      hostId: HOST_NAME,
      slotIndex: 0,
      held: true,
      seatTool: 'opencode',
      hostName: HOST_NAME,
      hostKind: 'opencode',
      transport: 'local',
      sshAlias: null,
      port: null,
      worktreePath: WORKTREE_PATH,
      reservedAtIso: NOW,
      releasedAtIso: null,
    });
    const releaseSpy = vi.spyOn(harness.executionJournal, 'releaseCapacityReservation');
    const result = await harness.useCase.startLaneRun(requestFixture());
    expect(result).toEqual({
      outcome: 'incomplete',
      runId: RUN_ID,
      attemptId: ATTEMPT_ID,
      step: 'reserve',
      reason: 'reservation-incomplete',
    });
    expect(releaseSpy).toHaveBeenCalledTimes(1);
    expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(false);
  });

  it('test 3g (KF-8): a fresh ssh reservation without an alias is released and reported incomplete reserve', async () => {
    const harness = makeHarness();
    harness.setCapacityAnswer({
      outcome: 'reserved',
      hostName: HOST_NAME,
      hostKind: 'opencode',
      worktreePath: WORKTREE_PATH,
      transport: 'ssh',
      sshAlias: null,
      port: 41001,
    });
    const releaseSpy = vi.spyOn(harness.executionJournal, 'releaseCapacityReservation');
    const result = await harness.useCase.startLaneRun(requestFixture());
    expect(result).toEqual({
      outcome: 'incomplete',
      runId: RUN_ID,
      attemptId: ATTEMPT_ID,
      step: 'reserve',
      reason: 'reservation-incomplete',
    });
    expect(releaseSpy).toHaveBeenCalledTimes(1);
    expect(releaseSpy).toHaveBeenCalledWith(ATTEMPT_ID, NOW);
    expect(harness.worktreeCalls).toHaveLength(0);
    expect(harness.briefCalls).toHaveLength(0);
    expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(false);
  });

  it('test 3h (KF-8): a fresh ssh reservation with a blank alias is released and reported incomplete reserve', async () => {
    const harness = makeHarness();
    harness.setCapacityAnswer({
      outcome: 'reserved',
      hostName: HOST_NAME,
      hostKind: 'opencode',
      worktreePath: WORKTREE_PATH,
      transport: 'ssh',
      sshAlias: '   ',
      port: 41001,
    });
    const releaseSpy = vi.spyOn(harness.executionJournal, 'releaseCapacityReservation');
    const result = await harness.useCase.startLaneRun(requestFixture());
    expect(result).toEqual({
      outcome: 'incomplete',
      runId: RUN_ID,
      attemptId: ATTEMPT_ID,
      step: 'reserve',
      reason: 'reservation-incomplete',
    });
    expect(releaseSpy).toHaveBeenCalledTimes(1);
    expect(releaseSpy).toHaveBeenCalledWith(ATTEMPT_ID, NOW);
    expect(harness.worktreeCalls).toHaveLength(0);
    expect(harness.briefCalls).toHaveLength(0);
    expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(false);
  });

  it('test 3i (KF-8): a fresh opencode reservation without a port is released and reported incomplete reserve', async () => {
    const harness = makeHarness();
    harness.setCapacityAnswer({
      outcome: 'reserved',
      hostName: HOST_NAME,
      hostKind: 'opencode',
      worktreePath: WORKTREE_PATH,
      transport: 'local',
      sshAlias: null,
      port: null,
    });
    const releaseSpy = vi.spyOn(harness.executionJournal, 'releaseCapacityReservation');
    const result = await harness.useCase.startLaneRun(requestFixture());
    expect(result).toEqual({
      outcome: 'incomplete',
      runId: RUN_ID,
      attemptId: ATTEMPT_ID,
      step: 'reserve',
      reason: 'reservation-incomplete',
    });
    expect(releaseSpy).toHaveBeenCalledTimes(1);
    expect(releaseSpy).toHaveBeenCalledWith(ATTEMPT_ID, NOW);
    expect(harness.worktreeCalls).toHaveLength(0);
    expect(harness.briefCalls).toHaveLength(0);
    expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(false);
  });

  it.each([
    ['worktree-unknown', 'worktree', 'worktree-unknown'],
    ['attempt-save-failed', 'attempt', 'attempt-save-failed'],
    ['run-exists', 'run', 'run-exists'],
  ])('test 4 (%s): a crash at that step keeps the reservation; the retry with the same ids completes', async (
    _name,
    step,
    reason,
  ) => {
    const harness = makeHarness();
    if (step === 'worktree') {
      harness.setWorktreeAnswers([{ outcome: 'unknown' }]);
    } else if (step === 'brief') {
      harness.setBriefAnswers(['rejected']);
    } else if (step === 'attempt') {
      harness.failNextAttemptSave();
    } else {
      harness.failNextRunCreate();
    }
    const first = await harness.useCase.startLaneRun(requestFixture());
    expect(first).toEqual({
      outcome: 'incomplete',
      runId: RUN_ID,
      attemptId: ATTEMPT_ID,
      step,
      reason,
    });
    expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(true);

    const retry = await harness.useCase.startLaneRun(requestFixture({ nowIso: LATER }));
    expect(retry).toEqual({
      outcome: 'started',
      runId: RUN_ID,
      attemptId: ATTEMPT_ID,
      hostName: HOST_NAME,
      worktreePath: WORKTREE_PATH,
    });
    expect(harness.capacityCalls).toHaveLength(1);
    expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(true);
    const run = await harness.runRepoStore.get(RUN_ID);
    expect(run?.attemptIds).toEqual([ATTEMPT_ID]);
    const attempts = await harness.attemptRepoStore.listAllAttempts();
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.state).toBe('intent-recorded');
  });

  it('writes the steps in the order reserve, worktree, brief, attempt, run', async () => {
    const harness = makeHarness();
    expect((await harness.useCase.startLaneRun(requestFixture())).outcome).toBe('started');
    expect(harness.stepLog).toEqual(['reserve', 'worktree', 'brief', 'attempt', 'run']);
  });

  it('retries a start that stopped after the worktree step: no second reserve, the later steps run once in order', async () => {
    const harness = makeHarness();
    harness.setWorktreeAnswers([{ outcome: 'unknown' }]);
    expect(await harness.useCase.startLaneRun(requestFixture())).toEqual({
      outcome: 'incomplete',
      runId: RUN_ID,
      attemptId: ATTEMPT_ID,
      step: 'worktree',
      reason: 'worktree-unknown',
    });
    expect(harness.stepLog).toEqual(['reserve', 'worktree']);
    expect(await harness.attemptRepoStore.findAttemptById(ATTEMPT_ID)).toBeNull();
    expect(await harness.runRepoStore.get(RUN_ID)).toBeNull();

    const retry = await harness.useCase.startLaneRun(requestFixture({ nowIso: LATER }));
    expect(retry).toEqual({
      outcome: 'started',
      runId: RUN_ID,
      attemptId: ATTEMPT_ID,
      hostName: HOST_NAME,
      worktreePath: WORKTREE_PATH,
    });
    expect(harness.stepLog).toEqual(['reserve', 'worktree', 'worktree', 'brief', 'attempt', 'run']);
    expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(true);
    expect(await harness.attemptRepoStore.listAllAttempts()).toHaveLength(1);
    expect((await harness.runRepoStore.get(RUN_ID))?.attemptIds).toEqual([ATTEMPT_ID]);

    // A third call with the same ids is a completed start: nothing is written again.
    expect((await harness.useCase.startLaneRun(requestFixture({ nowIso: LATER }))).outcome).toBe('started');
    expect(harness.stepLog).toHaveLength(6);
  });

  it('test ORR1: a retry that reuses the held reservation restarts its grace window at the retry time', async () => {
    const harness = makeHarness();
    harness.setWorktreeAnswers([{ outcome: 'unknown' }]);
    await harness.useCase.startLaneRun(requestFixture());
    const before = (await harness.executionJournal.listActiveReservations()).find((r) => r.attemptId === ATTEMPT_ID);
    expect(before?.reservedAtIso).toBe(NOW);

    const retryAt = '2026-10-27T10:30:00.000Z';
    await harness.useCase.startLaneRun(requestFixture({ nowIso: retryAt }));
    const after = (await harness.executionJournal.listActiveReservations()).find((r) => r.attemptId === ATTEMPT_ID);
    expect(after?.id).toBe(before?.id);
    expect(after?.reservedAtIso).toBe(retryAt);
    expect(harness.capacityCalls).toHaveLength(1);
  });

  describe('ORR1 reaper and retry race', () => {
    const GRACE_MS = 5 * 60_000;

    function reaperOver(harness: ReturnType<typeof makeHarness>): ReapOrphanReservationsUseCase {
      let counter = 0;
      return new ReapOrphanReservationsUseCase({
        executionJournal: harness.executionJournal,
        runRepo: { list: async () => [] },
        runJournal: {
          append: async (entry) => ({ outcome: 'appended' as const, entry }),
          listForRun: async () => [],
        },
        attemptRepo: { findAttemptById: (id: string) => harness.attemptRepoStore.findAttemptById(id) },
        newUlid: () => {
          counter += 1;
          return `01JB${'0'.repeat(18)}${String(counter).padStart(4, '0')}`;
        },
      });
    }

    async function crashedStart(harness: ReturnType<typeof makeHarness>): Promise<void> {
      harness.setWorktreeAnswers([{ outcome: 'unknown' }]);
      const first = await harness.useCase.startLaneRun(requestFixture());
      expect(first).toMatchObject({ outcome: 'incomplete', step: 'worktree' });
    }

    async function heldReservations(harness: ReturnType<typeof makeHarness>) {
      return await harness.executionJournal.listActiveReservations();
    }

    it('reap then retry: the reaper releases the stale reservation and the retry re-reserves cleanly', async () => {
      const harness = makeHarness();
      await crashedStart(harness);
      const retryAt = '2026-10-27T11:00:00.000Z';
      const reaped = await reaperOver(harness).reapOrphanReservations({
        dryRun: false,
        nowIso: retryAt,
        releaseUnstartedNoAttempt: true,
      });
      expect(reaped).toMatchObject({ outcome: 'reaped' });
      expect(await heldReservations(harness)).toHaveLength(0);

      const retry = await harness.useCase.startLaneRun(requestFixture({ nowIso: retryAt }));
      expect(retry).toMatchObject({ outcome: 'started' });
      expect(harness.capacityCalls).toHaveLength(2);
      expect(await heldReservations(harness)).toHaveLength(1);
    });

    it('retry then reap: the refreshed reservation is within grace and survives the pass', async () => {
      const harness = makeHarness();
      await crashedStart(harness);
      const retryAt = '2026-10-27T11:00:00.000Z';
      harness.setWorktreeAnswers([{ outcome: 'unknown' }]);
      const retry = await harness.useCase.startLaneRun(requestFixture({ nowIso: retryAt }));
      expect(retry).toMatchObject({ outcome: 'incomplete', step: 'worktree' });

      const reaped = await reaperOver(harness).reapOrphanReservations({
        dryRun: false,
        nowIso: '2026-10-27T11:01:00.000Z',
        releaseUnstartedNoAttempt: true,
      });
      expect(reaped).toMatchObject({ outcome: 'reaped', released: [] });
      expect(await heldReservations(harness)).toHaveLength(1);
    });

    it('a release fenced on the pre-retry timestamp is refused once the retry refreshed the reservation', async () => {
      const harness = makeHarness();
      await crashedStart(harness);
      const [before] = await heldReservations(harness);
      harness.setWorktreeAnswers([{ outcome: 'unknown' }]);
      await harness.useCase.startLaneRun(requestFixture({ nowIso: '2026-10-27T11:00:00.000Z' }));
      const released = await harness.executionJournal.releaseCapacityReservationIfUnchanged!({
        attemptId: ATTEMPT_ID,
        reservationId: before!.id,
        attemptRevision: null,
        releasedAtIso: '2026-10-27T11:00:01.000Z',
        reservedAtIso: before!.reservedAtIso,
        readAttemptRevision: async () => null,
      });
      expect(released).toEqual({ outcome: 'changed' });
      expect(await heldReservations(harness)).toHaveLength(1);
    });

    it('the grace boundary: exactly graceMs old is released, one millisecond younger is not', async () => {
      const harness = makeHarness();
      await crashedStart(harness);
      const reservedMs = Date.parse(NOW);
      const younger = await reaperOver(harness).reapOrphanReservations({
        dryRun: false,
        nowIso: new Date(reservedMs + GRACE_MS - 1).toISOString(),
        releaseUnstartedNoAttempt: true,
      });
      expect(younger).toMatchObject({ outcome: 'reaped', released: [] });
      expect(await heldReservations(harness)).toHaveLength(1);

      const exact = await reaperOver(harness).reapOrphanReservations({
        dryRun: false,
        nowIso: new Date(reservedMs + GRACE_MS).toISOString(),
        releaseUnstartedNoAttempt: true,
      });
      expect(exact).toMatchObject({ outcome: 'reaped' });
      expect(await heldReservations(harness)).toHaveLength(0);
    });

    it('a refresh that throws fails closed as incomplete at reserve and runs nothing further', async () => {
      const harness = makeHarness();
      await crashedStart(harness);
      vi.spyOn(harness.executionJournal, 'refreshCapacityReservationIfHeld').mockRejectedValueOnce(new Error('boom'));
      const result = await harness.useCase.startLaneRun(requestFixture({ nowIso: LATER }));
      expect(result).toEqual({
        outcome: 'incomplete',
        runId: RUN_ID,
        attemptId: ATTEMPT_ID,
        step: 'reserve',
        reason: 'reservation-refresh-failed',
      });
      expect(harness.worktreeCalls).toHaveLength(1);
    });

    it('a reservation reaped between the read and the refresh is not re-held: the start fails closed', async () => {
      const harness = makeHarness();
      await crashedStart(harness);
      const real = harness.executionJournal.refreshCapacityReservationIfHeld!.bind(harness.executionJournal);
      vi.spyOn(harness.executionJournal, 'refreshCapacityReservationIfHeld').mockImplementationOnce(async (request) => {
        await harness.executionJournal.releaseCapacityReservation(ATTEMPT_ID, LATER);
        return await real(request);
      });
      const result = await harness.useCase.startLaneRun(requestFixture({ nowIso: LATER }));
      expect(result).toMatchObject({ outcome: 'incomplete', step: 'reserve', reason: 'reservation-refresh-failed' });
      expect(await heldReservations(harness)).toHaveLength(0);
    });
  });

  it('gives a registration the reason the start gives for the same brief, and none for a brief the start takes', async () => {
    const shared = { ...SEAT_PLAN['first-pass'][0]!, tool: 'opencode' as const };
    const briefs: readonly (readonly [Partial<PrepareBriefPackageRequest>, string | null])[] = [
      [{}, null],
      [{ acceptanceChecks: ['check-a', 'check-b', 'check-a'] }, 'brief-rejected: acceptanceChecks must be distinct names'],
      [{ acceptanceSpec: undefined }, 'no-acceptance-spec'],
      [{ prNotes: undefined }, 'pr-notes-missing'],
      [{ independentReviewer: shared.model }, 'brief-rejected: Independent reviewer model must differ from the implementer model'],
    ];
    for (const [change, expected] of briefs) {
      const brief = briefFixture(change);
      const harness = makeHarness();
      const result = await harness.useCase.startLaneRun(requestFixture({ brief }));
      expect('reason' in result ? result.reason : null).toBe(expected);
      expect(startBriefRefusal(brief, { repository: 'https://example.com/other.git' })).toBe(expected);
    }
  });

  it('refuses for a registration nothing that depends on the seat the start will give the brief', () => {
    const profile = { repository: 'https://example.com/other.git' };
    const modelAssignment = { ...briefFixture().modelAssignment, model: 'model-of-no-seat' };
    expect(startBriefRefusal(briefFixture({ modelAssignment }), profile)).toBeNull();
    const independentReviewer = briefFixture().modelAssignment.model;
    expect(startBriefRefusal(briefFixture({ independentReviewer, seatPlan: undefined }), profile)).toBeNull();
  });

  it('refuses a malformed list of expected artifacts at the start with the reason the prepare gives', async () => {
    const profile = { repository: 'https://example.com/other.git' };
    const useCase = new PrepareBriefPackageUseCase({ ...PREPARE_PORTS, worktreePath: '/wt' });
    const hole: string[] = ['docs/out.md'];
    delete hole[0];
    const malformed: readonly (readonly [string, unknown, string])[] = [
      ['a traversal', ['../escape'], 'expectedArtifacts entry is not a valid worktree-relative path: ../escape'],
      ['an absolute path', ['/etc/a'], 'expectedArtifacts entry is not a valid worktree-relative path: /etc/a'],
      ['no list at all', 'docs/out.md', 'expectedArtifacts must be an array of strings'],
      ['no list in the brief', undefined, 'expectedArtifacts must be an array of strings'],
      ['a hole in the list', hole, 'expectedArtifacts entry is not a valid worktree-relative path: undefined'],
      ['a number as an entry', [42], 'expectedArtifacts entry is not a valid worktree-relative path: 42'],
      ['null as an entry', [null], 'expectedArtifacts entry is not a valid worktree-relative path: null'],
      ['an object as an entry', [{ toString: 1 }], 'expectedArtifacts entry is not a valid worktree-relative path: an object'],
    ];
    for (const [name, expectedArtifacts, reason] of malformed) {
      const brief = briefFixture({ expectedArtifacts: expectedArtifacts as readonly string[] });
      const prepared = await useCase.prepareBriefPackage({ ...brief, worktreePath: '/wt' });
      expect(prepared, name).toEqual({ outcome: 'rejected', reason });
      expect(startBriefRefusal(brief, profile), name).toBe(`brief-rejected: ${reason}`);
    }
    for (const expectedArtifacts of [[], ['docs/out.md']]) {
      expect(startBriefRefusal(briefFixture({ expectedArtifacts }), profile)).toBeNull();
    }
    // A brief with a second fault, in the reviewer, is refused for the list: both the start and the prepare name the
    // list first.
    const both = briefFixture({
      expectedArtifacts: ['../escape'] as readonly string[],
      independentReviewer: briefFixture().modelAssignment.model,
    });
    expect(startBriefRefusal(both, profile)).toBe(
      'brief-rejected: expectedArtifacts entry is not a valid worktree-relative path: ../escape',
    );
    expect(await useCase.prepareBriefPackage({ ...both, worktreePath: '/wt' })).toEqual({
      outcome: 'rejected',
      reason: 'expectedArtifacts entry is not a valid worktree-relative path: ../escape',
    });
  });

  it('takes a list of expected artifacts up to the limits of the acceptance gate and refuses one past them', async () => {
    const profile = { repository: 'https://example.com/other.git' };
    const ports = {
      ...PREPARE_PORTS,
      artifactPort: {
        ...PREPARE_PORTS.artifactPort,
        async verifyIgnoredPaths({ candidatePaths }: { readonly candidatePaths: readonly string[] }) {
          return { outcome: 'ignored' as const, checkedPaths: [...candidatePaths] };
        },
      },
    };
    const useCase = new PrepareBriefPackageUseCase({ ...ports, worktreePath: '/wt' });
    const list = (length: number) => Array.from({ length }, (_unused, index) => `docs/${index}.md`);
    const cases: readonly (readonly [string, readonly string[], string | null])[] = [
      ['1024 entries', list(1024), null],
      ['1025 entries', list(1025), 'expectedArtifacts must not hold more than 1024 entries'],
      ['an entry of 16384 characters', ['d'.repeat(16_384)], null],
      ['an entry of 16385 characters', ['d'.repeat(16_385)], 'an expectedArtifacts entry must not be longer than 16384 characters'],
      ['the same entry twice', ['docs/out.md', 'docs/out.md'], null],
      ['a reserved name inside a path', ['docs/constructor'], null],
      ...['  ', '__proto__', 'constructor', 'prototype'].map(
        (entry) => [`the entry "${entry}"`, [entry], 'an expectedArtifacts entry must not be blank or a reserved name'] as const,
      ),
    ];
    for (const [name, expectedArtifacts, reason] of cases) {
      const brief = briefFixture({ expectedArtifacts });
      expect(startBriefRefusal(brief, profile), name).toBe(reason === null ? null : `brief-rejected: ${reason}`);
      const prepared = await useCase.previewBriefPackage({ ...brief, worktreePath: '/wt', proseMarkdown: '# Brief' });
      expect(prepared.outcome, name).toBe(reason === null ? 'previewed' : 'rejected');
    }
  });

  it('takes a brief whose frozen manifest the review can read and refuses a larger one, in encoded bytes', async () => {
    const profile = { repository: 'https://example.com/other.git' };
    const reason = `the frozen manifest of this brief must be at most ${BRIEF_PACKAGE_MAX_MANIFEST_BYTES} bytes`;
    const placed: string[] = [];
    const useCase = new PrepareBriefPackageUseCase({
      ...PREPARE_PORTS,
      worktreePath: '/wt',
      artifactPort: {
        ...PREPARE_PORTS.artifactPort,
        async verifyIgnoredPaths({ candidatePaths }) {
          return { outcome: 'ignored', checkedPaths: [...candidatePaths] };
        },
        async placeFrozenBrief({ manifestJson }) {
          placed.push(manifestJson);
          return { outcome: 'refused', reason: 'only the text is read here' };
        },
      },
    });
    const bytesOf = (text: string) => new TextEncoder().encode(text).byteLength;
    // Most of the text is two-byte letters, so a count of characters would stay far below the limit.
    const briefOf = (padding: number) =>
      briefFixture({ expectedArtifacts: [...Array.from({ length: 7 }, () => '\u00e9'.repeat(16_384)), ...['a', 'b'].map((name) => name.repeat(8_000)), 'd'.repeat(padding)] });
    const prepare = (padding: number) => useCase.prepareBriefPackage({ ...briefOf(padding), worktreePath: '/wt', proseMarkdown: '# Brief' });
    await prepare(1);
    const full = 1 + BRIEF_PACKAGE_MAX_MANIFEST_BYTES - bytesOf(placed[0] ?? '');
    expect(full).toBeGreaterThan(1);

    await prepare(full);
    expect(placed).toHaveLength(2);
    expect(bytesOf(placed[1] ?? '')).toBe(BRIEF_PACKAGE_MAX_MANIFEST_BYTES);
    expect(computeBriefPackageDigest({ prose: '# Brief', manifestRaw: placed[1] })).toMatchObject({ ok: true });
    expect(startBriefRefusal(briefOf(full), profile)).toBeNull();

    expect(await prepare(full + 1)).toEqual({ outcome: 'rejected', reason });
    expect(placed).toHaveLength(2);
    // The start knows neither the attempt nor the seat, so it refuses from a few hundred bytes further on.
    expect(startBriefRefusal(briefOf(full + 400), profile)).toBe(`brief-rejected: ${reason}`);
  });

  it('never throws for an entry that cannot be turned into text', async () => {
    const profile = { repository: 'https://example.com/other.git' };
    const brief = briefFixture({ expectedArtifacts: [{ toString: 1 }] as unknown as readonly string[] });
    expect(() => startBriefRefusal(brief, profile)).not.toThrow();
    expect(startBriefRefusal(brief, profile)).toBe(
      'brief-rejected: expectedArtifacts entry is not a valid worktree-relative path: an object',
    );
    const useCase = new PrepareBriefPackageUseCase({ ...PREPARE_PORTS, worktreePath: '/wt' });
    await expect(useCase.prepareBriefPackage({ ...brief, worktreePath: '/wt' })).resolves.toEqual({
      outcome: 'rejected',
      reason: 'expectedArtifacts entry is not a valid worktree-relative path: an object',
    });
  });

  it('test 4c: a brief rejection classified acceptance-spec-shell maps to brief-acceptance-spec-shell', async () => {
    const harness = makeHarness();
    harness.setBriefAnswers([
      { outcome: 'rejected', reason: '<redacted>', reasonClass: 'acceptance-spec-shell' },
    ]);
    const result = await harness.useCase.startLaneRun(requestFixture());
    expect(result).toEqual({
      outcome: 'incomplete',
      runId: RUN_ID,
      attemptId: ATTEMPT_ID,
      step: 'brief',
      reason: 'brief-acceptance-spec-shell: <redacted>',
    });
    expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(false);
  });

  it('test 4d: a brief rejection without reasonClass still maps to brief-rejected', async () => {
    const harness = makeHarness();
    harness.setBriefAnswers([{ outcome: 'rejected', reason: 'example brief rejection' }]);
    const result = await harness.useCase.startLaneRun(requestFixture());
    expect(result).toEqual({
      outcome: 'incomplete',
      runId: RUN_ID,
      attemptId: ATTEMPT_ID,
      step: 'brief',
      reason: 'brief-rejected: example brief rejection',
    });
    expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(false);
  });

  it('test 4e: the brief rejection detail is carried, so an operator need not reconstruct the request', async () => {
    const harness = makeHarness();
    harness.setBriefAnswers([
      { outcome: 'rejected', reason: 'acceptanceChecks must be distinct names' },
    ]);
    const result = await harness.useCase.startLaneRun(requestFixture());
    // The class stays the prefix, so callers matching on it keep working.
    expect(result).toMatchObject({ step: 'brief' });
    expect(result).toHaveProperty('reason');
    const reason = (result as { reason: string }).reason;
    expect(reason.startsWith('brief-rejected')).toBe(true);
    expect(reason).toContain('acceptanceChecks must be distinct names');
  });

  it('test 4f: a long multi-line rejection reason is flattened and bounded', async () => {
    const harness = makeHarness();
    harness.setBriefAnswers([
      { outcome: 'rejected', reason: 'line one\nline two   spaced\n' + 'x'.repeat(500) },
    ]);
    const result = await harness.useCase.startLaneRun(requestFixture());
    const reason = (result as { reason: string }).reason;
    expect(reason).not.toContain('\n');
    expect(reason).toContain('line one line two spaced');
    // class + ': ' + at most 200 detail characters
    expect(reason.length).toBeLessThanOrEqual('brief-rejected'.length + 2 + 200);
  });

  it('test 4j: duplicate acceptanceChecks names are refused with the brief refusal reason before the reserve, with zero capacity calls, no worktree or brief call and no start-incomplete fact', async () => {
    const harness = makeHarness();
    const result = await harness.useCase.startLaneRun(
      requestFixture({
        brief: briefFixture({ acceptanceChecks: ['check-a', 'check-b', 'check-a'] }),
      }),
    );
    // The refusal shape and the reason string are exactly what the brief step
    // would have produced for the same request.
    expect(result).toEqual({
      outcome: 'incomplete',
      runId: RUN_ID,
      attemptId: ATTEMPT_ID,
      step: 'brief',
      reason: 'brief-rejected: acceptanceChecks must be distinct names',
    });
    // Nothing was reserved, prepared or authored for a request the brief
    // refuses on its face.
    expect(harness.capacityCalls).toHaveLength(0);
    expect(harness.worktreeCalls).toHaveLength(0);
    expect(harness.briefCalls).toHaveLength(0);
    expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(false);
    expect(await harness.executionJournal.listStartIncompleteForAttempt(ATTEMPT_ID)).toEqual({
      outcome: 'listed',
      facts: [],
    });
  });

  it('test 4k: an acceptance-spec-shell refusal from the static brief check keeps the brief-acceptance-spec-shell class and reserves nothing', async () => {
    const harness = makeHarness();
    const result = await harness.useCase.startLaneRun(
      requestFixture({
        brief: briefFixture({
          acceptanceSpec: {
            commitRequired: true,
            diffCheck: true,
            commands: [{ argv: ['bash', '-c', 'echo hi'] }],
          },
        }),
      }),
    );
    expect(result).toMatchObject({ outcome: 'incomplete', step: 'brief' });
    expect((result as { reason: string }).reason.startsWith('brief-acceptance-spec-shell')).toBe(
      true,
    );
    expect(harness.capacityCalls).toHaveLength(0);
    expect(harness.briefCalls).toHaveLength(0);
    expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(false);
  });

  it('test 4l: a rejected brief releases the reservation, keeps the worktree and records the start-incomplete fact', async () => {
    const harness = makeHarness();
    harness.setBriefAnswers([{ outcome: 'rejected', reason: 'example brief rejection' }]);
    const result = await harness.useCase.startLaneRun(requestFixture());
    expect(result).toMatchObject({ outcome: 'incomplete', step: 'brief' });
    expect(harness.capacityCalls).toHaveLength(1);
    expect(harness.briefCalls).toHaveLength(1);
    expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(false);
    expect(harness.worktreeCalls).toHaveLength(1);
    const listed = await harness.executionJournal.listStartIncompleteForAttempt(ATTEMPT_ID);
    expect(JSON.stringify(listed)).toContain('brief-rejected');
  });

  it('test RM-C1: a brief-rejected start frees the slot and records the fact (class and step)', async () => {
    const harness = makeHarness();
    harness.setBriefAnswers([{ outcome: 'rejected', reason: 'example brief rejection' }]);
    await harness.useCase.startLaneRun(requestFixture());
    expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(false);
    const listed = await harness.executionJournal.listStartIncompleteForAttempt(ATTEMPT_ID);
    expect(listed).toMatchObject({ outcome: 'listed' });
    const text = JSON.stringify(listed);
    expect(text).toContain('brief-rejected');
    expect(text).toContain('"brief"');
  });

  it('test RM-C7: a release for a rejected start leaves another attempt\'s held reservation held', async () => {
    const harness = makeHarness();
    harness.setBriefAnswers([{ outcome: 'rejected', reason: 'example brief rejection' }]);
    await harness.executionJournal.saveCapacityReservation({
      id: 'res-other-1',
      attemptId: 'attempt-other-1',
      hostId: HOST_NAME,
      slotIndex: 1,
      held: true,
      seatTool: 'opencode',
      hostName: HOST_NAME,
      hostKind: 'opencode',
      transport: 'local',
      sshAlias: null,
      port: 41002,
      worktreePath: '/tmp/fleet-example/other',
      reservedAtIso: NOW,
      releasedAtIso: null,
    } as never);
    await harness.useCase.startLaneRun(requestFixture());
    expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(false);
    expect(await heldFor(harness.executionJournal, 'attempt-other-1')).toBe(true);
  });

  it('test RM-C8: with no reservation held for the attempt at release time, no release is attempted', async () => {
    const harness = makeHarness();
    harness.setBriefAnswers([{ outcome: 'rejected', reason: 'example brief rejection' }]);
    const spy = vi.spyOn(harness.executionJournal, 'releaseCapacityReservation');
    const original = harness.executionJournal.listActiveReservations.bind(harness.executionJournal);
    let calls = 0;
    vi.spyOn(harness.executionJournal, 'listActiveReservations').mockImplementation(async () => {
      calls += 1;
      // The start's own reserve lookup (first call) sees the real state; the
      // fence lookup after the rejection sees nothing held.
      return calls === 1 ? original() : [];
    });
    const result = await harness.useCase.startLaneRun(requestFixture());
    expect(result).toMatchObject({ outcome: 'incomplete', step: 'brief' });
    expect(spy).not.toHaveBeenCalled();
  });

  it('test RM-C6: without an append method the reservation is still released', async () => {
    const harness = makeHarness();
    harness.setBriefAnswers([{ outcome: 'rejected', reason: 'example brief rejection' }]);
    (harness.executionJournal as unknown as Record<string, unknown>).appendStartIncomplete = undefined;
    const result = await harness.useCase.startLaneRun(requestFixture());
    expect(result).toMatchObject({ outcome: 'incomplete', step: 'brief' });
    expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(false);
  });

  it('test RM-C3: a retry after a rejected brief re-reserves and completes once the brief is accepted', async () => {
    const harness = makeHarness();
    harness.setBriefAnswers(['rejected']);
    await harness.useCase.startLaneRun(requestFixture());
    expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(false);
    const retry = await harness.useCase.startLaneRun(requestFixture({ nowIso: LATER }));
    expect(retry).toMatchObject({ outcome: 'started' });
    expect(harness.capacityCalls).toHaveLength(2);
    expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(true);
  });

  it('test RM-C4: a worktree-step failure still holds the reservation', async () => {
    const harness = makeHarness();
    harness.setWorktreeAnswers([{ outcome: 'unknown' }]);
    const result = await harness.useCase.startLaneRun(requestFixture());
    expect(result).toMatchObject({ outcome: 'incomplete', step: 'worktree' });
    expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(true);
  });

  it.each([
    ['throws', () => { throw new Error('release failed'); }],
    ['returns false', async () => false],
  ])('test RM-C5: a release that %s is attempted once and never alters the result', async (_n, impl) => {
    const baseline = makeHarness();
    baseline.setBriefAnswers([{ outcome: 'rejected', reason: 'example brief rejection' }]);
    const expected = await baseline.useCase.startLaneRun(requestFixture());

    const harness = makeHarness();
    harness.setBriefAnswers([{ outcome: 'rejected', reason: 'example brief rejection' }]);
    const spy = vi
      .spyOn(harness.executionJournal, 'releaseCapacityReservation')
      .mockImplementation(impl as never);
    const result = await harness.useCase.startLaneRun(requestFixture());
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]?.[0]).toBe(ATTEMPT_ID);
    expect(result).toEqual(expected);
  });

  it('test 4g: a rejection with no reason string keeps the bare class', async () => {
    const harness = makeHarness();
    harness.setBriefAnswers([{ outcome: 'rejected', reason: '   ' }]);
    const result = await harness.useCase.startLaneRun(requestFixture());
    expect(result).toMatchObject({ step: 'brief', reason: 'brief-rejected' });
  });

  it('test 4m: a rejected brief whose reason is a number or an object with a throwing toString yields the bare class, never a throw', async () => {
    for (const hostile of [42, { toString: () => { throw new Error('must not run'); } }]) {
      const harness = makeHarness();
      harness.setBriefAnswers([{ outcome: 'rejected', reason: hostile as never }]);
      const result = await harness.useCase.startLaneRun(requestFixture());
      expect(result).toEqual({
        outcome: 'incomplete',
        runId: RUN_ID,
        attemptId: ATTEMPT_ID,
        step: 'brief',
        reason: 'brief-rejected',
      });
      expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(false);
    }
  });

  it('test 4n: an empty baseCommit passes the pre-reserve static check and the start reaches started', async () => {
    const harness = makeHarness();
    const result = await harness.useCase.startLaneRun(
      requestFixture({ brief: briefFixture({ baseCommit: '' }) }),
    );
    expect(result).toMatchObject({ outcome: 'started' });
    expect(harness.capacityCalls).toHaveLength(1);
  });

  it('test 5: a retry after completion returns started and calls no fake again', async () => {
    const harness = makeHarness();
    expect(await harness.useCase.startLaneRun(requestFixture())).toMatchObject({ outcome: 'started' });
    expect(await harness.useCase.startLaneRun(requestFixture({ nowIso: LATER }))).toEqual({
      outcome: 'started',
      runId: RUN_ID,
      attemptId: ATTEMPT_ID,
      hostName: HOST_NAME,
      worktreePath: WORKTREE_PATH,
    });
    expect(harness.capacityCalls).toHaveLength(1);
    expect(harness.worktreeCalls).toHaveLength(1);
    expect(harness.briefCalls).toHaveLength(1);
  });

  it('test 5b: a retry after completion with neither runner host nor held reservation returns incomplete attempt', async () => {
    const harness = makeHarness();
    const created = await harness.runRepoStore.create({
      version: 1,
      runId: RUN_ID,
      workOrderId: 'wo-example-1',
      tier: 2,
      seatPlanRef: DIGEST,
      cursors: { 'first-pass': null, fix: null, review: null },
      round: 0,
      attemptIds: [ATTEMPT_ID],
      prNumber: null,
      parked: null,
      parkCount: 0,
      lease: null,
      revision: 1,
      runPolicyRevision: 'policy-example-1',
    });
    expect(created.outcome).toBe('saved');
    const result = await harness.useCase.startLaneRun(requestFixture());
    expect(result).toEqual({
      outcome: 'incomplete',
      runId: RUN_ID,
      attemptId: ATTEMPT_ID,
      step: 'attempt',
      reason: 'attempt-incomplete',
    });
    expect(harness.capacityCalls).toHaveLength(0);
    expect(harness.worktreeCalls).toHaveLength(0);
    expect(harness.briefCalls).toHaveLength(0);
  });

  it('test 5c (KF-10): a retry that updates an existing attempt without a runner stamps the recorded host', async () => {
    const harness = makeHarness();
    // A crash after the attempt save (before the run record) left the attempt
    // without a runner; the retry with the same ids must stamp it.
    await harness.attemptRepoStore.saveAttempt({
      id: ATTEMPT_ID,
      workOrderId: 'wo-example-1',
      kind: 'initial',
      fixNumber: 0,
      priorAttemptId: null,
      worktreePath: WORKTREE_PATH,
      baseCommit: COMMIT,
      state: 'intent-recorded',
      outcome: null,
      briefDigest: DIGEST,
      briefPackagePath: WORKTREE_PATH + '/.lane/brief.md',
      sessionId: null,
      completionReceipt: null,
      artifacts: null,
      seatPlan: SEAT_PLAN,
      seatSelection: { role: 'first-pass', seatIndex: 0, seatId: 'fp-1', model: 'model-example-1', tool: 'opencode', variant: null, agent: null },
      reviewerSeat: null,
      createdAtIso: NOW,
      updatedAtIso: NOW,
    } as AttemptRecord);
    const result = await harness.useCase.startLaneRun(requestFixture({ nowIso: LATER }));
    expect(result).toEqual({
      outcome: 'started',
      runId: RUN_ID,
      attemptId: ATTEMPT_ID,
      hostName: HOST_NAME,
      worktreePath: WORKTREE_PATH,
    });
    const attempt = await harness.attemptRepoStore.findAttemptById(ATTEMPT_ID);
    expect(attempt?.runner).toEqual({
      kind: 'opencode',
      hostName: HOST_NAME,
      host: null,
      remotePort: 41001,
      agent: null,
      model: null,
      variant: null,
    });
  });

  it('test 6: abandon releases a reserve-only crash, cancels a prepared attempt and refuses a completed start', async () => {
    const reserveOnly = makeHarness();
    reserveOnly.setWorktreeAnswers([{ outcome: 'unknown' }]);
    expect(await reserveOnly.useCase.startLaneRun(requestFixture())).toMatchObject({
      outcome: 'incomplete',
      step: 'worktree',
    });
    expect(await reserveOnly.useCase.abandonStart({ runId: RUN_ID, attemptId: ATTEMPT_ID, nowIso: LATER })).toEqual({
      outcome: 'abandoned',
      capacity: 'released',
      attemptCancelled: false,
    });
    expect(await heldFor(reserveOnly.executionJournal, ATTEMPT_ID)).toBe(false);
    expect(await reserveOnly.attemptRepoStore.findAttemptById(ATTEMPT_ID)).toBeNull();
    expect(reserveOnly.worktreeCalls).toHaveLength(1);

    const attemptCrash = makeHarness();
    attemptCrash.failNextRunCreate();
    expect(await attemptCrash.useCase.startLaneRun(requestFixture())).toMatchObject({
      outcome: 'incomplete',
      step: 'run',
    });
    expect(await attemptCrash.useCase.abandonStart({ runId: RUN_ID, attemptId: ATTEMPT_ID, nowIso: LATER })).toEqual({
      outcome: 'abandoned',
      capacity: 'released',
      attemptCancelled: true,
    });
    const cancelled = await attemptCrash.attemptRepoStore.findAttemptById(ATTEMPT_ID);
    expect(cancelled?.state).toBe('cancelled');
    expect(await heldFor(attemptCrash.executionJournal, ATTEMPT_ID)).toBe(false);
    expect(attemptCrash.worktreeCalls).toHaveLength(1);

    const completed = makeHarness();
    expect(await completed.useCase.startLaneRun(requestFixture())).toMatchObject({ outcome: 'started' });
    expect(await completed.useCase.abandonStart({ runId: RUN_ID, attemptId: ATTEMPT_ID, nowIso: LATER })).toEqual({
      outcome: 'refused',
      reason: 'run-exists',
    });
  });

  it('test 6b: abandon of a completed step-4 attempt releases the slot; a retry start with the same ids is never re-reserved', async () => {
    const harness = makeHarness();
    // Crash at step 5: the attempt exists (`intent-recorded`), the
    // reservation is held.
    harness.failNextRunCreate();
    expect(await harness.useCase.startLaneRun(requestFixture())).toMatchObject({
      outcome: 'incomplete',
      step: 'run',
    });
    expect(await harness.attemptRepoStore.findAttemptById(ATTEMPT_ID)).toMatchObject({
      state: 'intent-recorded',
    });

    // Abandon: the attempt is cancelled record-only and the slot released.
    expect(
      await harness.useCase.abandonStart({ runId: RUN_ID, attemptId: ATTEMPT_ID, nowIso: LATER }),
    ).toEqual({ outcome: 'abandoned', capacity: 'released', attemptCancelled: true });
    expect(await harness.attemptRepoStore.findAttemptById(ATTEMPT_ID)).toMatchObject({
      state: 'cancelled',
    });
    expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(false);

    // A retry start with the same ids refuses without reserving, preparing
    // the worktree or rewriting the brief: the attempt is no longer
    // prepared.
    const briefCallsBefore = harness.briefCalls.length;
    const retry = await harness.useCase.startLaneRun(requestFixture({ nowIso: LATER }));
    expect(retry).toEqual({
      outcome: 'incomplete',
      runId: RUN_ID,
      attemptId: ATTEMPT_ID,
      step: 'attempt',
      reason: 'attempt-differs',
    });
    expect(harness.capacityCalls).toHaveLength(1); // only the first start's reserve
    expect(harness.worktreeCalls).toHaveLength(1); // only the first start's call
    expect(harness.briefCalls).toHaveLength(briefCallsBefore);
  });

  it('test 6c: abandon of a cancelled attempt releases its held reservation', async () => {
    const harness = makeHarness();
    await harness.attemptRepoStore.saveAttempt({
      id: ATTEMPT_ID,
      workOrderId: 'wo-example-1',
      kind: 'initial',
      fixNumber: 0,
      priorAttemptId: null,
      worktreePath: WORKTREE_PATH,
      baseCommit: COMMIT,
      state: 'cancelled',
      outcome: null,
      briefDigest: DIGEST,
      briefPackagePath: WORKTREE_PATH + '/.lane/brief.md',
      sessionId: null,
      completionReceipt: null,
      artifacts: null,
      seatPlan: SEAT_PLAN,
      seatSelection: { role: 'first-pass', seatIndex: 0, seatId: 'fp-1', model: 'model-example-1', tool: 'opencode', variant: null, agent: null },
      reviewerSeat: null,
      createdAtIso: NOW,
      updatedAtIso: NOW,
    });
    await harness.executionJournal.saveCapacityReservation({
      id: 'res-example-held',
      attemptId: ATTEMPT_ID,
      hostId: HOST_NAME,
      slotIndex: 0,
      held: true,
      seatTool: 'opencode',
      hostName: HOST_NAME,
      hostKind: 'opencode',
      transport: 'local',
      sshAlias: null,
      port: null,
      worktreePath: WORKTREE_PATH,
      reservedAtIso: NOW,
      releasedAtIso: null,
    });
    const releaseSpy = vi.spyOn(harness.executionJournal, 'releaseCapacityReservation');
    expect(
      await harness.useCase.abandonStart({ runId: RUN_ID, attemptId: ATTEMPT_ID, nowIso: LATER }),
    ).toEqual({ outcome: 'abandoned', capacity: 'released', attemptCancelled: false });
    expect(releaseSpy).toHaveBeenCalledWith(ATTEMPT_ID, LATER);
    expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(false);
  });

  /** What abandoning does with an attempt in each state; the compiler checks that none is missing. */
  const ABANDON_BY_STATE: Record<AttemptStateValue, 'cancels' | 'releases' | 'keeps'> = {
    'intent-recorded': 'cancels',
    dispatching: 'keeps',
    running: 'keeps',
    reconciling: 'keeps',
    blocked: 'keeps',
    ended: 'releases',
    collected: 'releases',
    cancelled: 'releases',
  };
  const statesThat = (effect: 'releases' | 'keeps') =>
    ATTEMPT_STATES.filter((state) => ABANDON_BY_STATE[state] === effect);

  /** A start that stopped before the run record, its saved attempt then read back in `state`. */
  async function abandonAttemptIn(state: string) {
    const harness = makeHarness();
    harness.failNextRunCreate();
    await harness.useCase.startLaneRun(requestFixture());
    const saved = (await harness.attemptRepoStore.findAttemptById(ATTEMPT_ID))!;
    vi.spyOn(harness.attemptRepoStore, 'findAttemptById').mockResolvedValue({ ...saved, state } as AttemptRecord);
    const releaseSpy = vi.spyOn(harness.executionJournal, 'releaseCapacityReservation');
    const result = await harness.useCase.abandonStart({ runId: RUN_ID, attemptId: ATTEMPT_ID, nowIso: LATER });
    return { result, releaseSpy, held: await heldFor(harness.executionJournal, ATTEMPT_ID) };
  }

  it('an attempt that may still run keeps its reservation', async () => {
    for (const state of [...statesThat('keeps'), 'state-from-elsewhere']) {
      const { result, releaseSpy, held } = await abandonAttemptIn(state);
      expect(result, state).toEqual({ outcome: 'refused', reason: 'attempt-not-prepared' });
      expect(releaseSpy, state).not.toHaveBeenCalled();
      expect(held, state).toBe(true);
    }
  });

  it('an ended attempt releases its reservation', async () => {
    for (const state of statesThat('releases')) {
      const { result, held } = await abandonAttemptIn(state);
      expect(result, state).toEqual({ outcome: 'abandoned', capacity: 'released', attemptCancelled: false });
      expect(held, state).toBe(false);
    }
  });

  it('test 2c: a model assignment that is not the selected first-pass seat is refused before any reserve', async () => {
    const twoSeatPlan = {
      version: 1 as const,
      'first-pass': [
        { id: 'fp-1', model: 'model-example-1', tool: 'opencode' },
        { id: 'fp-2', model: 'model-example-2', tool: 'opencode' },
      ],
      fix: [{ id: 'fx-1', model: 'model-example-1', tool: 'opencode' }],
      review: [],
    };
    const harness = makeHarness();
    // The first pass starts at seat 0; the assignment names the second seat.
    const result = await harness.useCase.startLaneRun(
      requestFixture({
        brief: briefFixture({
          seatPlan: twoSeatPlan,
          modelAssignment: {
            model: 'model-example-2',
            variant: 'default',
            fallbackModel: 'model-example-2',
            seatTool: 'opencode',
          },
        }),
      }),
    );
    expect(result).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(harness.capacityCalls).toHaveLength(0);
    expect(harness.worktreeCalls).toHaveLength(0);
    expect(harness.briefCalls).toHaveLength(0);
    expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(false);
    expect(await harness.attemptRepoStore.listAllAttempts()).toEqual([]);
  });

  it('test 2e: a start whose first-pass seat names an agent accepts an assignment that names it (KF-7)', async () => {
    const agentSeatPlan = {
      version: 1 as const,
      'first-pass': [{ id: 'fp-1', model: 'model-example-1', tool: 'opencode', agent: 'lane' }],
      fix: [{ id: 'fx-1', model: 'model-example-1', tool: 'opencode' }],
      review: [],
    };
    const harness = makeHarness();
    const result = await harness.useCase.startLaneRun(
      requestFixture({
        brief: briefFixture({
          seatPlan: agentSeatPlan,
          modelAssignment: {
            model: 'model-example-1',
            variant: 'default',
            fallbackModel: 'model-example-2',
            seatTool: 'opencode',
            agent: 'lane',
          },
        }),
      }),
    );
    expect(result).toEqual({
      outcome: 'started',
      runId: RUN_ID,
      attemptId: ATTEMPT_ID,
      hostName: HOST_NAME,
      worktreePath: WORKTREE_PATH,
    });
  });

  it('test 2f: a start whose plan seat names an agent refuses an assignment that does not (KF-7)', async () => {
    const agentSeatPlan = {
      version: 1 as const,
      'first-pass': [{ id: 'fp-1', model: 'model-example-1', tool: 'opencode', agent: 'lane' }],
      fix: [{ id: 'fx-1', model: 'model-example-1', tool: 'opencode' }],
      review: [],
    };
    const harness = makeHarness();
    const result = await harness.useCase.startLaneRun(
      requestFixture({ brief: briefFixture({ seatPlan: agentSeatPlan }) }),
    );
    expect(result).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(harness.capacityCalls).toHaveLength(0);
    expect(harness.worktreeCalls).toHaveLength(0);
    expect(harness.briefCalls).toHaveLength(0);
    expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(false);
    expect(await harness.attemptRepoStore.listAllAttempts()).toEqual([]);
  });

  it('test 7: after a start the driver\'s first step is dispatch, without an admit call', async () => {
    const harness = makeHarness();
    expect(await harness.useCase.startLaneRun(requestFixture())).toMatchObject({ outcome: 'started' });

    const leased = await harness.runRepo.acquireLease(RUN_ID, {
      holderId: 'driver-example-1',
      observedFence: 0,
      leaseUntilIso: LEASE_UNTIL,
      nowIso: NOW,
    });
    expect(leased.outcome).toBe('saved');

    const admitCalls: unknown[] = [];
    const dispatchCalls: unknown[] = [];
    const deps: AdvanceLaneRunDependencies = {
      runRepo: harness.runRepoStore,
      runJournal: harness.runJournal,
      attemptRepo: harness.attemptRepoStore,
      executionJournal: harness.executionJournal,
      artifactPort: {
        readBriefManifest: async () => FROZEN_MANIFEST_JSON,
        readBriefFile: async () => BRIEF_PROSE,
        verifyArtifactManifest: async () => ({ outcome: 'missing' }),
      },
      reconcileAttempt: {
        reconcileAttempt: async (request) => ({ outcome: 'not-found', attemptId: request.attemptId }),
      },
      admission: {
        admit: async (request) => {
          admitCalls.push(request);
          return { outcome: 'admitted' };
        },
      },
      newUlid: makeUlidMinter(),
      dispatchAttempt: {
        dispatchAttempt: async (request) => {
          dispatchCalls.push(request);
          const attempt = await harness.attemptRepoStore.findAttemptById(request.attemptId);
          if (attempt === null) {
            throw new Error('example dispatch of a missing attempt');
          }
          return { outcome: 'started', attempt: attempt as AttemptRecord, sessionId: 'session-example-1' };
        },
      } satisfies DispatchAttemptPort,
    };
    const advance = new AdvanceLaneRunUseCase(deps);
    const result = await advance.advanceLaneRun({
      runId: RUN_ID,
      lease: { holderId: 'driver-example-1', fence: 1 },
      halted: false,
      nowIso: LATER,
    });
    expect(result).toMatchObject({ outcome: 'acted', step: 'dispatch' });
    expect(dispatchCalls).toHaveLength(1);
    expect(admitCalls).toHaveLength(0);
  });

  it('test 8: the worktree, brief and attempt follow the resolved forge base tip (CB2)', async () => {
    const TIP = 'b'.repeat(40);
    const withBranch = makeHarness({ workOrder: storedWorkOrder({ baseBranch: 'chain/example' }) });
    withBranch.setResolveTipAnswer({ outcome: 'resolved', tip: TIP });
    expect(await withBranch.useCase.startLaneRun(requestFixture())).toMatchObject({ outcome: 'started' });
    const branchRun = await withBranch.runRepoStore.get(RUN_ID);
    expect(branchRun?.baseBranch).toBe('chain/example');
    expect(withBranch.worktreeCalls).toHaveLength(1);
    expect(withBranch.worktreeCalls[0]).toMatchObject({
      branch: 'fleet/' + RUN_ID,
      baseCommit: TIP,
    });
    expect(Object.hasOwn(withBranch.worktreeCalls[0], 'baseBranch')).toBe(false);
    expect(withBranch.briefCalls).toHaveLength(1);
    expect(withBranch.briefCalls[0]?.baseCommit).toBe(TIP);
    const attempt = await withBranch.attemptRepoStore.findAttemptById(ATTEMPT_ID);
    expect(attempt?.baseCommit).toBe(TIP);
    expect(withBranch.resolveTipCalls).toHaveLength(1);
    expect(withBranch.resolveTipCalls[0]?.baseBranch).toBe('chain/example');

    const withoutKey = makeHarness();
    expect(await withoutKey.useCase.startLaneRun(requestFixture())).toMatchObject({ outcome: 'started' });
    const plainRun = await withoutKey.runRepoStore.get(RUN_ID);
    expect(plainRun?.baseBranch).toBe('main');
    expect(withoutKey.resolveTipCalls).toHaveLength(1);
    expect(withoutKey.resolveTipCalls[0]?.baseBranch).toBe('main');
  });

  it('test 8b: a missing forge base refuses base-branch-missing and releases the reservation', async () => {
    const harness = makeHarness();
    harness.setResolveTipAnswer({ outcome: 'missing' });
    const result = await harness.useCase.startLaneRun(requestFixture());
    expect(result).toEqual({ outcome: 'refused', reason: 'base-branch-missing' });
    expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(false);
    expect(harness.worktreeCalls).toHaveLength(0);
    expect(harness.briefCalls).toHaveLength(0);
    expect(await harness.attemptRepoStore.listAllAttempts()).toEqual([]);
    expect(await harness.runRepoStore.list()).toEqual([]);
  });

  it('test 8c: an unknown forge tip is incomplete worktree base-tip-unknown with the reservation held', async () => {
    for (const answer of [{ outcome: 'unknown' }, { outcome: 'refused', reason: 'invalid-request' }] as const) {
      const harness = makeHarness();
      harness.setResolveTipAnswer(answer);
      const result = await harness.useCase.startLaneRun(requestFixture());
      expect(result).toEqual({
        outcome: 'incomplete',
        runId: RUN_ID,
        attemptId: ATTEMPT_ID,
        step: 'worktree',
        reason: 'base-tip-unknown',
      });
      expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(true);
      expect(harness.worktreeCalls).toHaveLength(0);
      expect(harness.briefCalls).toHaveLength(0);
      expect(await harness.attemptRepoStore.listAllAttempts()).toEqual([]);
    }
  });

  it('records worktree-clone-config-untrusted in the ledger and keeps the reservation held', async () => {
    const answers: Array<{ readonly name: string; readonly masked: string; readonly prepare?: PrepareLaneWorktreeResult; readonly tip?: ResolveBaseTipResult }> = [
      {
        name: 'prepare',
        masked: 'remote.<sub>.promisor',
        prepare: { outcome: 'refused', reason: 'clone-config-untrusted', keys: ['remote.<sub>.promisor'] },
      },
      {
        name: 'base tip',
        masked: 'http.<sub>.proxy',
        tip: { outcome: 'refused', reason: 'clone-config-untrusted', keys: ['http.<sub>.proxy'] },
      },
    ];
    for (const answer of answers) {
      const harness = makeHarness();
      if (answer.prepare !== undefined) {
        harness.setWorktreeAnswers([answer.prepare]);
      }
      if (answer.tip !== undefined) {
        harness.setResolveTipAnswer(answer.tip);
      }
      const result = await harness.useCase.startLaneRun(requestFixture());
      expect(result, answer.name).toEqual({
        outcome: 'incomplete',
        runId: RUN_ID,
        attemptId: ATTEMPT_ID,
        step: 'worktree',
        reason: `worktree-clone-config-untrusted: ${answer.masked}`,
      });
      expect(await heldFor(harness.executionJournal, ATTEMPT_ID), answer.name).toBe(true);
      expect(harness.briefCalls).toHaveLength(0);
      const listed = await harness.executionJournal.listStartIncompleteForAttempt(ATTEMPT_ID);
      expect(listed, answer.name).toEqual({
        outcome: 'listed',
        facts: [
          {
            attemptId: ATTEMPT_ID,
            runId: RUN_ID,
            step: 'worktree',
            reasonCode: 'worktree-clone-config-untrusted',
            recordedAtIso: NOW,
          },
        ],
      });
    }
  });

  it('words the attention summary for an untrusted clone configuration as a refusal', () => {
    const summary = crashedStartNoticeSummary({
      slotIndex: 1,
      attemptId: ATTEMPT_ID,
      fact: {
        attemptId: ATTEMPT_ID,
        runId: RUN_ID,
        step: 'worktree',
        reasonCode: 'worktree-clone-config-untrusted',
        recordedAtIso: NOW,
      },
    });
    expect(summary).toContain('refused: clone configuration has keys that run commands or redirect traffic');
    expect(summary).not.toContain('crashed');
  });

  it('test 8d: a pre-seeded intent-recorded attempt reuses its base tip without resolving the forge tip', async () => {
    const harness = makeHarness();
    const OTHER_TIP = 'c'.repeat(40);
    await harness.attemptRepoStore.saveAttempt({
      id: ATTEMPT_ID,
      workOrderId: 'wo-example-1',
      kind: 'initial',
      fixNumber: 0,
      priorAttemptId: null,
      worktreePath: WORKTREE_PATH,
      baseCommit: OTHER_TIP,
      state: 'intent-recorded',
      outcome: null,
      briefDigest: DIGEST,
      briefPackagePath: WORKTREE_PATH + '/.lane/brief.md',
      sessionId: null,
      completionReceipt: null,
      artifacts: null,
      seatPlan: SEAT_PLAN,
      seatSelection: { role: 'first-pass', seatIndex: 0, seatId: 'fp-1', model: 'model-example-1', tool: 'opencode', variant: null, agent: null },
      reviewerSeat: null,
      createdAtIso: NOW,
      updatedAtIso: NOW,
    } as AttemptRecord);
    const result = await harness.useCase.startLaneRun(requestFixture({ nowIso: LATER }));
    expect(result).toMatchObject({ outcome: 'started' });
    expect(harness.resolveTipCalls).toHaveLength(0);
    expect(harness.worktreeCalls).toHaveLength(1);
    expect(harness.worktreeCalls[0]?.baseCommit).toBe(OTHER_TIP);
    expect(harness.briefCalls[0]?.baseCommit).toBe(OTHER_TIP);
    const attempt = await harness.attemptRepoStore.findAttemptById(ATTEMPT_ID);
    expect(attempt?.baseCommit).toBe(OTHER_TIP);
    expect(attempt?.state).toBe('intent-recorded');
  });

  it('test 9: a later work-order edit does not rewrite a started run (CB1)', async () => {
    const harness = makeHarness({ workOrder: storedWorkOrder({ baseBranch: 'chain/example' }) });
    const first = await harness.useCase.startLaneRun(requestFixture());
    expect(first).toMatchObject({ outcome: 'started' });
    const before = await harness.runRepoStore.get(RUN_ID);
    expect(before?.baseBranch).toBe('chain/example');

    // The work order is edited afterwards: the run keeps its recorded value.
    harness.setWorkOrder(storedWorkOrder({ baseBranch: 'main', revision: 2, updatedAtIso: LATER }));
    const run = await harness.runRepoStore.get(RUN_ID);
    expect(run?.baseBranch).toBe('chain/example');

    // The retry with the same ids returns the existing run and writes it again never.
    const retry = await harness.useCase.startLaneRun(requestFixture());
    expect(retry).toMatchObject({ outcome: 'started' });
    expect(await harness.runRepoStore.get(RUN_ID)).toEqual(before);
  });

  it('test 10: a halted marker refuses before any write or port call (KA4)', async () => {
    const harness = makeHarness();
    expect(await harness.halt.set({ halted: true, nowIso: NOW })).toMatchObject({ outcome: 'changed' });
    const result = await harness.useCase.startLaneRun(requestFixture());
    // Echo nothing: the refusal deep-equals exactly the fixed token, no other key.
    expect(result).toEqual({ outcome: 'refused', reason: 'halted' });
    expect(harness.capacityCalls).toHaveLength(0);
    expect(harness.worktreeCalls).toHaveLength(0);
    expect(harness.briefCalls).toHaveLength(0);
    expect(await harness.executionJournal.listActiveReservations()).toEqual([]);
    expect(await harness.attemptRepoStore.listAllAttempts()).toEqual([]);
    expect(await harness.runRepoStore.list()).toEqual([]);
  });

  it('refuses a start that asks for a lane repository of its own where nothing can make one, before any write or port call', async () => {
    const harness = makeHarness({ laneRepository: 'own' });
    expect(await harness.useCase.startLaneRun(requestFixture())).toEqual({
      outcome: 'refused',
      reason: 'lane-repository-not-built',
      detail: "policy.conductor.laneRepository 'own' has no port here; set it to 'worktree' or remove it",
    });
    expect(harness.stepLog).toEqual([]);
    expect(await harness.executionJournal.listActiveReservations()).toEqual([]);
    expect(await harness.attemptRepoStore.listAllAttempts()).toEqual([]);
    expect(await harness.runRepoStore.list()).toEqual([]);
  });

  it('records the attempt before it makes the lane repository, and makes no worktree', async () => {
    const harness = makeHarness({ laneRepository: 'own', laneRepositoryPort: LANES });
    expect(await harness.useCase.startLaneRun(requestFixture())).toMatchObject({ outcome: 'started' });
    expect(harness.stepLog).toEqual(['reserve', 'attempt', 'lane-repository', 'brief', 'attempt', 'run']);
    expect(harness.worktreeCalls).toEqual([]);
    expect(await harness.attemptRepoStore.findAttemptById(ATTEMPT_ID)).toMatchObject({
      laneFolder: { form: 'own', baseCommit: COMMIT, receivedHead: null }, briefDigest: DIGEST, revision: 1,
    });
  });

  it('makes no worktree for a start that only holds its slot when a lane repository is asked for and nothing can make one', async () => {
    const options: { laneRepository: 'worktree' | 'own' } = { laneRepository: 'worktree' };
    const harness = makeHarness(options);
    harness.setWorktreeAnswers([{ outcome: 'unknown' }]);
    expect(await harness.useCase.startLaneRun(requestFixture())).toMatchObject({ outcome: 'incomplete', step: 'worktree' });
    options.laneRepository = 'own';
    expect(await harness.useCase.startLaneRun(requestFixture({ nowIso: LATER }))).toMatchObject({
      outcome: 'incomplete', step: 'worktree', reason: 'worktree-unknown: not-configured',
    });
    expect(harness.worktreeCalls).toHaveLength(1);
  });

  it.each<[string, Partial<typeof LANES>, string]>([
    ['the read is refused', { read: { outcome: 'refused', reason: 'clone-config-untrusted' } }, 'worktree-clone-config-untrusted: clone-config-untrusted'],
    ['the read has no answer', { read: { outcome: 'unknown', reason: 'lane-head' } }, 'worktree-unknown: lane-head'],
    ['the read throws', { read: null }, 'worktree-unknown: lane-read'],
    ['a lane is there without a record', { read: { outcome: 'present', head: COMMIT, branch: null, clean: true } }, 'worktree-path-exists-other: lane-without-record'],
  ])('writes nothing but the reservation when %s', async (_name, answers, reason) => {
    const harness = makeHarness({ laneRepository: 'own', laneRepositoryPort: { ...LANES, ...answers } });
    expect(await harness.useCase.startLaneRun(requestFixture())).toMatchObject({ outcome: 'incomplete', step: 'worktree', reason });
    expect(harness.stepLog).toEqual(['reserve']);
  });

  it.each<[string, Partial<typeof LANES>, string]>([
    ['is refused', { create: { outcome: 'refused', reason: 'base-missing' } }, 'worktree-git-refused: base-missing'],
    ['has a branch in its way', { create: { outcome: 'refused', reason: 'branch-in-use' } }, 'worktree-branch-exists-other: branch-in-use'],
    ['has no answer', { create: { outcome: 'unknown', reason: 'lane-clone' } }, 'worktree-unknown: lane-clone'],
    ['throws', { create: null }, 'worktree-unknown: lane-create'],
  ])('places no brief and makes no worktree when the making %s', async (_name, answers, reason) => {
    const harness = makeHarness({ laneRepository: 'own', laneRepositoryPort: { ...LANES, ...answers } });
    expect(await harness.useCase.startLaneRun(requestFixture())).toMatchObject({ outcome: 'incomplete', step: 'worktree', reason });
    expect(harness.stepLog).toEqual(['reserve', 'attempt', 'lane-repository']);
    expect(await harness.runRepoStore.list()).toEqual([]);
  });

  it('starts in a worktree when the setting says so and records no lane folder field', async () => {
    const harness = makeHarness({ laneRepository: 'worktree' });
    expect(await harness.useCase.startLaneRun(requestFixture())).toMatchObject({ outcome: 'started' });
    expect(harness.worktreeCalls).toHaveLength(1);
    const saved = await harness.attemptRepoStore.findAttemptById(ATTEMPT_ID);
    expect(saved).not.toBeNull();
    expect(Object.hasOwn(saved!, 'laneFolder')).toBe(false);
  });

  it('answers a repeated start of a run that has started, whatever the lane repository setting says now', async () => {
    const options: { laneRepository: 'worktree' | 'own' } = { laneRepository: 'worktree' };
    const harness = makeHarness(options);
    const first = await harness.useCase.startLaneRun(requestFixture());
    expect(first).toMatchObject({ outcome: 'started' });
    options.laneRepository = 'own';
    expect(await harness.useCase.startLaneRun(requestFixture())).toEqual(first);
    expect(harness.worktreeCalls).toHaveLength(1);
  });

  it.each(['worktree', 'attempt', 'run'])(
    'finishes a start that stopped at the %s step although the setting asks for an own lane repository by then',
    async (step) => {
      // The path holds what a worktree start made there, and no lane repository.
      const laneRepositoryPort = { ...LANES, read: { outcome: 'refused', reason: 'lane-not-known' } as const };
      const options: { laneRepository: 'worktree' | 'own'; laneRepositoryPort: typeof LANES } = { laneRepository: 'worktree', laneRepositoryPort };
      const harness = makeHarness(options);
      if (step === 'worktree') {
        harness.setWorktreeAnswers([{ outcome: 'unknown' }]);
      } else if (step === 'attempt') {
        harness.failNextAttemptSave();
      } else {
        harness.failNextRunCreate();
      }
      expect(await harness.useCase.startLaneRun(requestFixture())).toMatchObject({ outcome: 'incomplete', step });
      options.laneRepository = 'own';
      expect(await harness.useCase.startLaneRun(requestFixture({ nowIso: LATER }))).toMatchObject({ outcome: 'started' });
      expect(harness.capacityCalls).toHaveLength(1);
      expect(await harness.attemptRepoStore.listAllAttempts()).toHaveLength(1);
    },
  );

  it('test 11: an unreadable halt marker refuses fail closed before any write (KA4)', async () => {
    // The real adapter over a real temp state directory whose marker bytes no
    // record parses (the state-files.test.ts unreadable pattern): read()
    // never throws, it reads `unreadable`, which is a halt.
    const dir = mkdtempSync(join(tmpdir(), 'fleet-v2-start-lane-run-test-'));
    writeFileSync(join(dir, 'conductor-halt.json'), '{ not json', 'utf8');
    const harness = makeHarness({ halt: new ConductorHaltAdapter({ stateDir: dir }) });
    const result = await harness.useCase.startLaneRun(requestFixture());
    expect(result).toEqual({ outcome: 'refused', reason: 'halted' });
    expect(harness.capacityCalls).toHaveLength(0);
    expect(harness.worktreeCalls).toHaveLength(0);
    expect(harness.briefCalls).toHaveLength(0);
    expect(await harness.executionJournal.listActiveReservations()).toEqual([]);
    expect(await harness.attemptRepoStore.listAllAttempts()).toEqual([]);
    expect(await harness.runRepoStore.list()).toEqual([]);
  });

  it('test 12: a halt read that throws refuses fail closed before any write (KA4)', async () => {
    // The only hand-written stub this lane adds: it stubs the port contract
    // (a `read` that rejects), not a command.
    const harness = makeHarness({
      halt: {
        read: async () => {
          throw new Error('example halt read failure');
        },
        set: async () => ({ outcome: 'refused', reason: 'invalid-request' }),
      },
    });
    const result = await harness.useCase.startLaneRun(requestFixture());
    expect(result).toEqual({ outcome: 'refused', reason: 'halted' });
    expect(harness.capacityCalls).toHaveLength(0);
    expect(harness.worktreeCalls).toHaveLength(0);
    expect(harness.briefCalls).toHaveLength(0);
    expect(await harness.executionJournal.listActiveReservations()).toEqual([]);
    expect(await harness.attemptRepoStore.listAllAttempts()).toEqual([]);
    expect(await harness.runRepoStore.list()).toEqual([]);
  });

  it('test 13: a clear halt marker (absent file) lets a start complete end to end (KA4)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fleet-v2-start-lane-run-test-'));
    const harness = makeHarness({ halt: new ConductorHaltAdapter({ stateDir: dir }) });
    const result = await harness.useCase.startLaneRun(requestFixture());
    expect(result).toEqual({
      outcome: 'started',
      runId: RUN_ID,
      attemptId: ATTEMPT_ID,
      hostName: HOST_NAME,
      worktreePath: WORKTREE_PATH,
    });
    expect(harness.capacityCalls).toHaveLength(1);
    expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(true);
  });

  it('test 14: a halted retry of an incomplete start refuses without changing the existing reservation (KA4)', async () => {
    const harness = makeHarness();
    // An earlier incomplete start leaves a held reservation.
    harness.setWorktreeAnswers([{ outcome: 'unknown' }]);
    expect(await harness.useCase.startLaneRun(requestFixture())).toMatchObject({
      outcome: 'incomplete',
      step: 'worktree',
    });
    expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(true);
    expect(harness.capacityCalls).toHaveLength(1);
    // Now halted: the retry refuses and leaves that reservation untouched.
    expect(await harness.halt.set({ halted: true, nowIso: NOW })).toMatchObject({ outcome: 'changed' });
    const retry = await harness.useCase.startLaneRun(requestFixture({ nowIso: LATER }));
    expect(retry).toEqual({ outcome: 'refused', reason: 'halted' });
    expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(true);
    expect(harness.capacityCalls).toHaveLength(1);
    expect(harness.worktreeCalls).toHaveLength(1);
    expect(harness.briefCalls).toHaveLength(0);
  });

  it('test 15: abandonStart stays available while halted and releases the held reservation (KA4)', async () => {
    const harness = makeHarness();
    harness.setWorktreeAnswers([{ outcome: 'unknown' }]);
    expect(await harness.useCase.startLaneRun(requestFixture())).toMatchObject({
      outcome: 'incomplete',
      step: 'worktree',
    });
    expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(true);
    expect(await harness.halt.set({ halted: true, nowIso: NOW })).toMatchObject({ outcome: 'changed' });
    expect(
      await harness.useCase.abandonStart({ runId: RUN_ID, attemptId: ATTEMPT_ID, nowIso: LATER }),
    ).toEqual({ outcome: 'abandoned', capacity: 'released', attemptCancelled: false });
    expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(false);
  });

  it('appends a brief-rejected fact and does not store the prepare detail', async () => {
    const harness = makeHarness();
    harness.setBriefAnswers([{ outcome: 'rejected', reason: 'worktreePath is required' }]);
    const result = await harness.useCase.startLaneRun(requestFixture());

    expect(result).toEqual({
      outcome: 'incomplete',
      runId: RUN_ID,
      attemptId: ATTEMPT_ID,
      step: 'brief',
      reason: 'brief-rejected: worktreePath is required',
    });
    const listed = await harness.executionJournal.listStartIncompleteForAttempt(ATTEMPT_ID);
    expect(listed).toEqual({
      outcome: 'listed',
      facts: [
        {
          attemptId: ATTEMPT_ID,
          runId: RUN_ID,
          step: 'brief',
          reasonCode: 'brief-rejected',
          recordedAtIso: NOW,
        },
      ],
    });
    // The prepare sentence never reaches the ledger.
    expect(JSON.stringify(listed)).not.toContain('worktreePath');
  });

  it('returns incomplete with the reason intact when the journal append throws', async () => {
    const harness = makeHarness();
    harness.setBriefAnswers([{ outcome: 'rejected', reason: 'worktreePath is required' }]);
    const journal = harness.executionJournal as unknown as Record<string, unknown>;
    const append = journal.appendStartIncomplete;
    journal.appendStartIncomplete = async () => {
      throw new Error('example ledger failure');
    };
    const result = await harness.useCase.startLaneRun(requestFixture());

    expect(result).toEqual({
      outcome: 'incomplete',
      runId: RUN_ID,
      attemptId: ATTEMPT_ID,
      step: 'brief',
      reason: 'brief-rejected: worktreePath is required',
    });
    journal.appendStartIncomplete = append;
    expect(await harness.executionJournal.listStartIncompleteForAttempt(ATTEMPT_ID)).toEqual({
      outcome: 'listed',
      facts: [],
    });
  });

  it('returns incomplete when the journal has no start-incomplete method', async () => {
    const harness = makeHarness();
    harness.setBriefAnswers([{ outcome: 'rejected', reason: 'worktreePath is required' }]);
    const journal = harness.executionJournal as unknown as Record<string, unknown>;
    const append = journal.appendStartIncomplete;
    delete journal.appendStartIncomplete;
    const result = await harness.useCase.startLaneRun(requestFixture());

    expect(result).toEqual({
      outcome: 'incomplete',
      runId: RUN_ID,
      attemptId: ATTEMPT_ID,
      step: 'brief',
      reason: 'brief-rejected: worktreePath is required',
    });
    journal.appendStartIncomplete = append;
  });
});

const PLATFORM_REPOSITORY = 'https://github.com/martinkrakowski/fleet-v2.git';

describe('StartLaneRunUseCase CI-parity gate freezing (GATE1)', () => {
  it('freezes the full CI-parity command set into the brief it hands the prepare, keeping the request command', async () => {
    const harness = makeHarness({ profileRepository: PLATFORM_REPOSITORY });
    const result = await harness.useCase.startLaneRun(requestFixture());
    expect(result.outcome).toBe('started');
    const frozen = harness.briefCalls[0]?.acceptanceSpec as {
      commands: readonly { argv: readonly string[] }[];
    };
    const argvList = frozen.commands.map((command) => command.argv);
    // The full CI-parity set, in the canonical order, with the request's own
    // command kept after it.
    expect(argvList.slice(0, CI_PARITY_GATE_ARGV.length)).toEqual(
      CI_PARITY_GATE_ARGV.map((argv) => [...argv]),
    );
    expect(argvList[CI_PARITY_GATE_ARGV.length]).toEqual(['node', '--eval', 'process.exit(0)']);
    // The CI-only checks are all present: the fixture checks, the full test
    // suite (never a filtered variant), the shell suite, sync:check,
    // lint:arch and the mandatory e2e command.
    const joined = argvList.map((argv) => argv.join(' '));
    for (const required of [
      'yarn check:model-family-fixtures',
      'node scripts/check-turbo-env.mjs',
      'node scripts/check-hostile-input-ratchet.mjs',
      'node scripts/check-duplication.mjs',
      'node scripts/check-matcherless-expect.mjs',
      'yarn build',
      'yarn typecheck',
      'yarn lint',
      'yarn lint:arch',
      'yarn sync:check',
      'yarn test',
      'yarn test:bin',
      'yarn test:e2e',
    ]) {
      expect(joined).toContain(required);
    }
  });

  it('leaves a non-platform project\'s declared commands untouched', async () => {
    const harness = makeHarness();
    const result = await harness.useCase.startLaneRun(requestFixture());
    expect(result.outcome).toBe('started');
    const frozen = harness.briefCalls[0] as PrepareBriefPackageUseCaseRequest;
    const argvList = (frozen.acceptanceSpec as { commands: readonly { argv: readonly string[] }[] }).commands.map(
      (command) => command.argv.join(' '),
    );
    expect(argvList).toEqual(['node --eval process.exit(0)']);
    expect(frozen.ciGateParity).toBe(false);
  });

  it('upgrades a filtered turbo test command to the full yarn test', async () => {
    const harness = makeHarness({ profileRepository: PLATFORM_REPOSITORY });
    const result = await harness.useCase.startLaneRun(
      requestFixture({
        brief: briefFixture({
          acceptanceSpec: {
            commitRequired: true,
            diffCheck: true,
            commands: [{ argv: ['turbo', 'test', '--filter=...[origin/main]'] }],
          },
        }),
      }),
    );
    expect(result.outcome).toBe('started');
    const frozen = harness.briefCalls[0]?.acceptanceSpec as {
      commands: readonly { argv: readonly string[] }[];
    };
    const joined = frozen.commands.map((command) => command.argv.join(' '));
    expect(joined).toContain('yarn test');
    expect(joined.some((line) => line.includes('--filter'))).toBe(false);
  });

  it('rebuilds declared acceptance checks 1:1 with the augmented commands', async () => {
    const harness = makeHarness({ profileRepository: PLATFORM_REPOSITORY });
    const result = await harness.useCase.startLaneRun(
      requestFixture({
        brief: briefFixture({
          acceptanceChecks: ['smoke'],
        }),
      }),
    );
    expect(result.outcome).toBe('started');
    const frozen = harness.briefCalls[0] as PrepareBriefPackageUseCaseRequest;
    const checks = frozen.acceptanceChecks as readonly string[];
    const spec = frozen.acceptanceSpec as { commands: readonly unknown[] };
    expect(checks).toHaveLength(spec.commands.length);
    expect(new Set(checks).size).toBe(checks.length);
    expect(checks).toContain('smoke');
  });

  it('refuses a spec that cannot carry the parity set before any reserve', async () => {
    const harness = makeHarness({ profileRepository: PLATFORM_REPOSITORY });
    const extras = Array.from({ length: 19 }, (_, index) => ({
      argv: ['node', '--eval', 'process.exit(' + String(index) + ')'],
    }));
    const result = await harness.useCase.startLaneRun(
      requestFixture({
        brief: briefFixture({
          acceptanceSpec: {
            commitRequired: true,
            diffCheck: true,
            commands: [...extras, { argv: ['node', '--eval', 'process.exit(more)'] }],
          },
        }),
      }),
    );
    expect(result).toMatchObject({ outcome: 'incomplete', step: 'brief' });
    expect(String((result as { reason: string }).reason)).toContain('20-command limit');
    expect(harness.capacityCalls).toHaveLength(0);
    expect(harness.worktreeCalls).toHaveLength(0);
    expect(harness.briefCalls).toHaveLength(0);
  });
});

describe('first-pass seat rotation at start', () => {
  const rotatingPlan = {
    version: 1 as const,
    'first-pass': [
      { id: 'fp-1', model: 'model-example-1', tool: 'opencode' },
      { id: 'fp-2', model: 'model-example-2', tool: 'opencode' },
      { id: 'fp-3', model: 'model-example-3', tool: 'opencode' },
    ],
    fix: [{ id: 'fx-1', model: 'model-example-1', tool: 'opencode' }],
    review: [],
  };

  /** A commit that hands out tickets 0, 1, 2, ... and selects through the real domain selector. */
  function ticketCommit() {
    let next = 0;
    const commitSeatSelection = vi.fn(async (request: { readonly seatPlan?: unknown }) => {
      const ticket = next;
      next += 1;
      const plan = SeatPlan.create(request.seatPlan).value!;
      const picked = selectSeat({ plan, role: 'first-pass', history: [], rotationStart: ticket });
      if (!picked.ok) {
        throw new Error('selection failed');
      }
      return {
        outcome: 'selected' as const,
        role: 'first-pass' as const,
        seatIndex: picked.seatIndex,
        seat: picked.seat,
        ticket,
        availableCount: 3,
      };
    });
    return { commitSeatSelection };
  }

  function start(harness: ReturnType<typeof makeHarness>, tier: 1 | 2) {
    return harness.useCase.startLaneRun(
      requestFixture({
        tier,
        brief: briefFixture({ seatPlan: rotatingPlan }),
      }),
    );
  }

  it('a Tier 1 start takes seat k mod n for ticket k and freezes that seat in the brief', async () => {
    for (const ticketsBefore of [0, 1, 2, 3]) {
      const commit = ticketCommit();
      for (let burned = 0; burned < ticketsBefore; burned += 1) {
        await commit.commitSeatSelection({ seatPlan: rotatingPlan });
      }
      const harness = makeHarness({ firstPassRotation: { enabled: true, commit } });
      const result = await start(harness, 1);
      expect(result.outcome).toBe('started');
      const expectedIndex = ticketsBefore % 3;
      expect(harness.briefCalls[0]?.modelAssignment.model).toBe('model-example-' + String(expectedIndex + 1));
      const [attempt] = await harness.attemptRepoStore.listAllAttempts();
      expect(attempt?.seatSelection?.seatIndex).toBe(expectedIndex);
    }
  });

  it('a Tier 2 start stays on seat 0 and takes no ticket, rotation on', async () => {
    const commit = ticketCommit();
    for (let burned = 0; burned < 4; burned += 1) {
      await commit.commitSeatSelection({ seatPlan: rotatingPlan });
    }
    commit.commitSeatSelection.mockClear();
    const harness = makeHarness({ firstPassRotation: { enabled: true, commit } });
    const result = await start(harness, 2);
    expect(result.outcome).toBe('started');
    expect(commit.commitSeatSelection).not.toHaveBeenCalled();
    expect(harness.briefCalls[0]?.modelAssignment.model).toBe('model-example-1');
    const [attempt] = await harness.attemptRepoStore.listAllAttempts();
    expect(attempt?.seatSelection?.seatIndex).toBe(0);
  });

  it('with rotation off, or unwired, a Tier 1 start is unchanged: seat 0, assignment checked, no ticket', async () => {
    const commit = ticketCommit();
    const off = makeHarness({ firstPassRotation: { enabled: false, commit } });
    expect((await start(off, 1)).outcome).toBe('started');
    expect(commit.commitSeatSelection).not.toHaveBeenCalled();
    expect(off.briefCalls[0]?.modelAssignment.model).toBe('model-example-1');
    const unwired = makeHarness();
    expect((await start(unwired, 1)).outcome).toBe('started');
    expect(unwired.briefCalls[0]?.modelAssignment.model).toBe('model-example-1');
  });

  it('no capacity takes no ticket, and the same-id retry then takes exactly one', async () => {
    const commit = ticketCommit();
    const harness = makeHarness({ firstPassRotation: { enabled: true, commit } });
    harness.setCapacityAnswer({ outcome: 'no-capacity' });
    expect((await start(harness, 1)).outcome).toBe('no-capacity');
    expect(commit.commitSeatSelection).not.toHaveBeenCalled();
    harness.setCapacityAnswer(null);
    expect((await start(harness, 1)).outcome).toBe('started');
    expect(commit.commitSeatSelection).toHaveBeenCalledTimes(1);
    expect(harness.briefCalls[0]?.modelAssignment.model).toBe('model-example-1');
  });

  it('a retry of a recorded attempt reuses its seat and takes no ticket, even with the tier or flag changed', async () => {
    const commit = ticketCommit();
    await commit.commitSeatSelection({ seatPlan: rotatingPlan });
    const harness = makeHarness({ firstPassRotation: { enabled: true, commit } });
    harness.failNextRunCreate();
    expect((await start(harness, 1)).outcome).toBe('incomplete');
    const [first] = await harness.attemptRepoStore.listAllAttempts();
    expect(first?.seatSelection?.seatIndex).toBe(1);
    commit.commitSeatSelection.mockClear();
    const retry = await start(harness, 2);
    expect(retry.outcome).toBe('started');
    expect(commit.commitSeatSelection).not.toHaveBeenCalled();
    expect(harness.briefCalls.at(-1)?.modelAssignment.model).toBe('model-example-2');
    const [after] = await harness.attemptRepoStore.listAllAttempts();
    expect(after?.seatSelection?.seatIndex).toBe(1);
  });

  it('a brief-request firstPassSeat auto never reaches prepare, on either tier', async () => {
    for (const tier of [1, 2] as const) {
      const harness = makeHarness({ firstPassRotation: { enabled: true, commit: ticketCommit() } });
      const result = await harness.useCase.startLaneRun(
        requestFixture({ tier, brief: briefFixture({ seatPlan: rotatingPlan, firstPassSeat: 'auto' }) }),
      );
      expect(result.outcome).toBe('started');
      expect((harness.briefCalls[0] as { firstPassSeat?: unknown }).firstPassSeat).toBeUndefined();
    }
  });

  it('the rotated assignment comes from the chosen seat alone: no agent or variant leaks from seat 0', async () => {
    const plan = {
      version: 1 as const,
      'first-pass': [
        { id: 'fp-1', model: 'model-example-1', tool: 'opencode', agent: 'lane', variant: 'high' },
        { id: 'fp-2', model: 'model-example-2', tool: 'opencode' },
      ],
      fix: [{ id: 'fx-1', model: 'model-example-1', tool: 'opencode' }],
      review: [],
    };
    const commit = ticketCommit();
    await commit.commitSeatSelection({ seatPlan: plan });
    const harness = makeHarness({ firstPassRotation: { enabled: true, commit } });
    const result = await harness.useCase.startLaneRun(requestFixture({ tier: 1, brief: briefFixture({ seatPlan: plan }) }));
    expect(result.outcome).toBe('started');
    const assignment = harness.briefCalls[0]?.modelAssignment;
    expect(assignment?.model).toBe('model-example-2');
    expect(assignment?.agent).toBeUndefined();
    expect(assignment?.variant).toBe('default');
  });

  it('a refused or exhausted commit refuses the start before any worktree or brief', async () => {
    const commit = {
      commitSeatSelection: vi.fn(async () => ({ outcome: 'refused' as const, code: 'ticket-conflict' as const, reason: 'x' })),
    };
    const harness = makeHarness({ firstPassRotation: { enabled: true, commit } });
    const result = await start(harness, 1);
    expect(result.outcome).toBe('incomplete');
    expect(harness.briefCalls).toHaveLength(0);
    expect(await harness.attemptRepoStore.listAllAttempts()).toEqual([]);
  });

  it('a retry of a recorded attempt with rotation disabled or unwired reuses the recorded seat and takes no ticket', async () => {
    for (const wiring of ['disabled', 'unwired'] as const) {
      const commit = ticketCommit();
      await commit.commitSeatSelection({ seatPlan: rotatingPlan });
      const harness = makeHarness({ firstPassRotation: { enabled: true, commit } });
      harness.failNextRunCreate();
      expect((await start(harness, 1)).outcome).toBe('incomplete');
      commit.commitSeatSelection.mockClear();
      const retryHarness = {
        ...harness,
        useCase: new StartLaneRunUseCase({
          ...(harness.useCase as unknown as { deps: StartLaneRunDependencies }).deps,
          ...(wiring === 'disabled' ? { firstPassRotation: { enabled: false, commit } } : { firstPassRotation: undefined }),
        }),
      };
      const retry = await start(retryHarness as ReturnType<typeof makeHarness>, 1);
      expect(retry.outcome).toBe('started');
      expect(commit.commitSeatSelection).not.toHaveBeenCalled();
      expect(harness.briefCalls.at(-1)?.modelAssignment.model).toBe('model-example-2');
      const [after] = await harness.attemptRepoStore.listAllAttempts();
      expect(after?.seatSelection?.seatIndex).toBe(1);
    }
  });

  it('a worktree failure takes no ticket, and the same-attempt retry takes exactly one', async () => {
    const commit = ticketCommit();
    const harness = makeHarness({ firstPassRotation: { enabled: true, commit } });
    harness.setWorktreeAnswers([{ outcome: 'unknown' } as never]);
    expect((await start(harness, 1)).outcome).toBe('incomplete');
    expect(commit.commitSeatSelection).not.toHaveBeenCalled();
    expect(harness.briefCalls).toHaveLength(0);
    expect((await start(harness, 1)).outcome).toBe('started');
    expect(commit.commitSeatSelection).toHaveBeenCalledTimes(1);
  });
});

describe('free seats and the first pass (CB17)', () => {
  const freePlan = {
    version: 1 as const,
    'first-pass': [
      { id: 'fp-free', model: 'model-example-1', tool: 'opencode' },
      { id: 'fp-paid', model: 'model-example-2', tool: 'opencode' },
    ],
    fix: [{ id: 'fx-1', model: 'model-example-1', tool: 'opencode' }],
    review: [],
  };
  const allFreePlan = {
    ...freePlan,
    'first-pass': [
      { id: 'fp-free', model: 'model-example-1', tool: 'opencode' },
      { id: 'fp-free-2', model: 'model-example-2', tool: 'opencode' },
    ],
  };

  it('a project that bars free seats starts a Tier 2 lane on the first seat that is not free', async () => {
    const harness = makeHarness({ freeSeatBar: async () => ['fp-free'] });
    const result = await harness.useCase.startLaneRun(
      requestFixture({ tier: 2, brief: briefFixture({ seatPlan: freePlan }) }),
    );
    expect(result.outcome).toBe('started');
    expect(harness.briefCalls[0]?.modelAssignment.model).toBe('model-example-2');
    const [attempt] = await harness.attemptRepoStore.listAllAttempts();
    expect(attempt?.seatSelection?.seatId).toBe('fp-paid');
  });

  it('a project that allows free seats still starts on seat 0', async () => {
    const harness = makeHarness({ freeSeatBar: async () => [] });
    const result = await harness.useCase.startLaneRun(
      requestFixture({ tier: 2, brief: briefFixture({ seatPlan: freePlan }) }),
    );
    expect(result.outcome).toBe('started');
    expect(harness.briefCalls[0]?.modelAssignment.model).toBe('model-example-1');
  });

  it('an all-free first-pass chain for a project that bars free seats is refused with the fixed reason', async () => {
    const harness = makeHarness({ freeSeatBar: async () => ['fp-free', 'fp-free-2'] });
    const result = await harness.useCase.startLaneRun(
      requestFixture({ tier: 2, brief: briefFixture({ seatPlan: allFreePlan }) }),
    );
    expect(result).toMatchObject({ outcome: 'refused', reason: 'free-seats-not-allowed-for-project' });
    expect(harness.briefCalls).toHaveLength(0);
  });

  it('a role with every seat turned off starts nothing, under its own reason', async () => {
    const harness = makeHarness({
      turnedOffSeats: (role) => (role === 'reviewer' ? { chain: ['r'], off: ['r'] } : { chain: [], off: [] }),
    });
    const result = await harness.useCase.startLaneRun(
      requestFixture({ tier: 2, brief: briefFixture({ seatPlan: freePlan }) }),
    );
    expect(result).toMatchObject({ outcome: 'refused', reason: 'no-active-seat' });
    expect(harness.briefCalls).toHaveLength(0);
  });

  it('starts nothing while the seat catalogue cannot be read', async () => {
    const harness = makeHarness({ turnedOffSeats: () => ({ chain: [], off: [], unreadable: true }) });
    const result = await harness.useCase.startLaneRun(
      requestFixture({ tier: 2, brief: briefFixture({ seatPlan: freePlan }) }),
    );
    expect(result).toMatchObject({ outcome: 'refused', reason: 'no-seat-plan' });
    expect(harness.briefCalls).toHaveLength(0);
  });

  it('starts nothing when the seat bar cannot be read', async () => {
    const harness = makeHarness({
      freeSeatBar: async () => {
        throw new SeatBarUnreadableError();
      },
    });
    const result = await harness.useCase.startLaneRun(
      requestFixture({ tier: 2, brief: briefFixture({ seatPlan: freePlan }) }),
    );
    expect(result).toMatchObject({ outcome: 'refused', reason: 'no-seat-plan' });
    expect(harness.briefCalls).toHaveLength(0);
  });

  describe('request plans must name catalogue seats', () => {
    const catalog = {
      readSeatCatalog: () => ({
        outcome: 'ok' as const,
        catalog: {
          seats: [
            { id: 'fp-free', tool: 'opencode', model: 'model-example-1', costClass: 'free' },
            { id: 'fp-paid', tool: 'opencode', model: 'model-example-2', costClass: 'paid' },
            { id: 'fx-1', tool: 'opencode', model: 'model-example-1', costClass: 'free' },
          ],
        },
      }),
    };
    const invented = {
      ...freePlan,
      'first-pass': [{ id: 'my-seat', model: 'model-example-2', tool: 'opencode' }],
    };

    it('a Tier 2 start with an invented seat id carrying a paid model is refused before any reserve', async () => {
      const harness = makeHarness({ seatCatalog: catalog, freeSeatBar: async () => [] });
      const result = await harness.useCase.startLaneRun(
        requestFixture({ tier: 2, brief: briefFixture({ seatPlan: invented, modelAssignment: { ...briefFixture().modelAssignment, model: 'model-example-2' } }) }),
      );
      expect(result).toMatchObject({ outcome: 'refused', reason: 'no-seat-plan' });
      expect(harness.capacityCalls).toHaveLength(0);
      expect(harness.worktreeCalls).toHaveLength(0);
    });

    it('a non-rotated Tier 1 start with an invented seat id is refused too', async () => {
      const commit = { commitSeatSelection: vi.fn() };
      const harness = makeHarness({
        seatCatalog: catalog,
        firstPassRotation: { enabled: false, commit: commit as unknown as NonNullable<StartLaneRunDependencies['firstPassRotation']>['commit'] },
      });
      const result = await harness.useCase.startLaneRun(requestFixture({ tier: 1, brief: briefFixture({ seatPlan: invented }) }));
      expect(result).toMatchObject({ outcome: 'refused', reason: 'no-seat-plan' });
      expect(harness.capacityCalls).toHaveLength(0);
    });

    it('a retry of a start already under way keeps its off-catalogue plan; a new start does not', async () => {
      const open = makeHarness({ freeSeatBar: async () => [] });
      open.failNextRunCreate();
      const first = await open.useCase.startLaneRun(requestFixture({ tier: 2, brief: briefFixture({ seatPlan: invented, modelAssignment: { ...briefFixture().modelAssignment, model: 'model-example-2' } }) }));
      expect(first.outcome).toBe('incomplete');
      const guarded = makeHarness({ seatCatalog: catalog, freeSeatBar: async () => [] });
      for (const saved of await open.attemptRepoStore.listAllAttempts()) {
        await guarded.attemptRepoStore.saveAttempt(saved);
      }
      const retry = await guarded.useCase.startLaneRun(requestFixture({ tier: 2, brief: briefFixture({ seatPlan: invented, modelAssignment: { ...briefFixture().modelAssignment, model: 'model-example-2' } }) }));
      expect(retry.outcome).not.toBe('refused');
    });

    it('a retry with a changed plan is refused, with the identical plan it passes', async () => {
      const brief = (seatPlan: typeof invented) =>
        briefFixture({ seatPlan, modelAssignment: { ...briefFixture().modelAssignment, model: 'model-example-2' } });
      const open = makeHarness({ freeSeatBar: async () => [] });
      open.failNextRunCreate();
      expect((await open.useCase.startLaneRun(requestFixture({ tier: 2, brief: brief(invented) }))).outcome).toBe('incomplete');
      const guarded = makeHarness({ seatCatalog: catalog, freeSeatBar: async () => [] });
      for (const saved of await open.attemptRepoStore.listAllAttempts()) {
        await guarded.attemptRepoStore.saveAttempt(saved);
      }
      const swapped = { ...invented, 'first-pass': [{ id: 'other-seat', model: 'model-example-2', tool: 'opencode' }] };
      expect(await guarded.useCase.startLaneRun(requestFixture({ tier: 2, brief: brief(swapped) }))).toMatchObject({
        outcome: 'refused',
        reason: 'no-seat-plan',
      });
      expect((await guarded.useCase.startLaneRun(requestFixture({ tier: 2, brief: brief(invented) }))).outcome).not.toBe('refused');
    });

    it('a plan of catalogue seats starts, and an unreadable catalogue refuses', async () => {
      const ok = makeHarness({ seatCatalog: catalog, freeSeatBar: async () => [] });
      expect((await ok.useCase.startLaneRun(requestFixture({ tier: 2, brief: briefFixture({ seatPlan: freePlan }) }))).outcome).toBe('started');
      const unknown = makeHarness({ seatCatalog: { readSeatCatalog: () => ({ outcome: 'unknown' as const, reason: 'x' }) } });
      expect(
        await unknown.useCase.startLaneRun(requestFixture({ tier: 2, brief: briefFixture({ seatPlan: freePlan }) })),
      ).toMatchObject({ outcome: 'refused', reason: 'no-seat-plan' });
    });
  });

  it('a single-tool rotated Tier 1 start with an all-free plan refuses before the reserve, worktree and ticket', async () => {
    const commit = { commitSeatSelection: vi.fn() };
    const harness = makeHarness({
      firstPassRotation: { enabled: true, commit: commit as unknown as NonNullable<StartLaneRunDependencies['firstPassRotation']>['commit'] },
      freeSeatBar: async () => ['fp-free', 'fp-free-2'],
    });
    const result = await harness.useCase.startLaneRun(
      requestFixture({ tier: 1, brief: briefFixture({ seatPlan: allFreePlan }) }),
    );
    expect(result).toMatchObject({ outcome: 'refused', reason: 'free-seats-not-allowed-for-project' });
    expect(commit.commitSeatSelection).not.toHaveBeenCalled();
    expect(harness.capacityCalls).toHaveLength(0);
    expect(harness.worktreeCalls).toHaveLength(0);
    expect(harness.briefCalls).toHaveLength(0);
  });

  it('a retry that reuses a recorded free seat is refused at start once the profile bars it', async () => {
    const open = makeHarness({ freeSeatBar: async () => [] });
    open.failNextRunCreate();
    expect((await open.useCase.startLaneRun(requestFixture({ tier: 2, brief: briefFixture({ seatPlan: freePlan }) }))).outcome).toBe('incomplete');
    const [recorded] = await open.attemptRepoStore.listAllAttempts();
    expect(recorded?.seatSelection?.seatId).toBe('fp-free');
    const barred = makeHarness({ freeSeatBar: async () => ['fp-free'] });
    for (const attempt of await open.attemptRepoStore.listAllAttempts()) {
      await barred.attemptRepoStore.saveAttempt(attempt);
    }
    const retry = await barred.useCase.startLaneRun(requestFixture({ tier: 2, brief: briefFixture({ seatPlan: freePlan }) }));
    expect(retry).toMatchObject({ outcome: 'refused', reason: 'free-seats-not-allowed-for-project' });
    expect(barred.worktreeCalls).toHaveLength(0);
  });

  it('a rotated Tier 1 start whose commit answers the free-seat refusal is refused with the fixed reason', async () => {
    const commit = {
      commitSeatSelection: vi.fn(async () => ({
        outcome: 'exhausted' as const,
        role: 'first-pass' as const,
        ticket: 0,
        availableCount: 0,
        reason: 'free-seats-not-allowed-for-project',
      })),
    };
    const harness = makeHarness({
      firstPassRotation: { enabled: true, commit: commit as unknown as NonNullable<StartLaneRunDependencies['firstPassRotation']>['commit'] },
    });
    // Mixed tools take the ticket before the reserve, where the fixed reason surfaces.
    const mixed = {
      ...allFreePlan,
      'first-pass': [
        { id: 'fp-free', model: 'model-example-1', tool: 'opencode' },
        { id: 'fp-free-2', model: 'model-example-2', tool: 'agy' },
      ],
    };
    const result = await harness.useCase.startLaneRun(
      requestFixture({ tier: 1, brief: briefFixture({ seatPlan: mixed }) }),
    );
    expect(result).toMatchObject({ outcome: 'refused', reason: 'free-seats-not-allowed-for-project' });
  });
});

describe('the daily request budget at a start', () => {
  const budgetPlan = {
    version: 1 as const,
    'first-pass': [
      { id: 'fp-1', model: 'model-example-1', tool: 'opencode' },
      { id: 'fp-2', model: 'model-example-2', tool: 'opencode' },
    ],
    fix: [{ id: 'fx-1', model: 'model-example-1', tool: 'opencode' }],
    review: [],
  };
  const budgetRequest = (tier: 1 | 2 = 2) =>
    requestFixture({ tier, brief: briefFixture({ seatPlan: budgetPlan }) });
  const okCatalog = {
    readSeatCatalog: () => ({
      outcome: 'ok' as const,
      catalog: {
        seats: [
          { id: 'fp-1', tool: 'opencode', model: 'model-example-1', dailyRequestBudget: 1 },
          { id: 'fp-2', tool: 'opencode', model: 'model-example-2' },
        ],
      },
    }),
  };

  it('an unreadable store rests no seat', async () => {
    const resolvers = [
      budgetRestingResolver({
        seatCatalog: { readSeatCatalog: () => ({ outcome: 'unknown' as const, reason: 'unreadable' }) },
        attempts: { listAllAttempts: async () => [] },
        nowIso: () => NOW,
      }),
      budgetRestingResolver({
        seatCatalog: okCatalog,
        attempts: {
          listAllAttempts: async () => {
            throw new Error('example attempt read failure');
          },
        },
        nowIso: () => NOW,
      }),
    ];
    for (const budgetResting of resolvers) {
      const harness = makeHarness({ budgetResting });
      expect((await harness.useCase.startLaneRun(budgetRequest())).outcome).toBe('started');
      const [attempt] = await harness.attemptRepoStore.listAllAttempts();
      expect(attempt?.seatSelection?.seatId).toBe('fp-1');
    }
  });

  it('a spent budget never lifts a barred seat', async () => {
    const harness = makeHarness({
      freeSeatBar: async () => ['fp-1'],
      budgetResting: async () => ['fp-2'],
    });
    const result = await harness.useCase.startLaneRun(budgetRequest());
    expect(result.outcome).toBe('started');
    const [attempt] = await harness.attemptRepoStore.listAllAttempts();
    expect(attempt?.seatSelection?.seatId).toBe('fp-2');
  });

  it('an unrotated start passes over a seat that spent its budget', async () => {
    const harness = makeHarness({ budgetResting: async () => ['fp-1'] });
    const result = await harness.useCase.startLaneRun(budgetRequest(1));
    expect(result.outcome).toBe('started');
    expect(harness.briefCalls[0]?.modelAssignment.model).toBe('model-example-2');
    const [attempt] = await harness.attemptRepoStore.listAllAttempts();
    expect(attempt?.seatSelection?.seatId).toBe('fp-2');
  });

  it('a start with every seat over budget uses the seat it would have used', async () => {
    const baseline = makeHarness();
    await baseline.useCase.startLaneRun(budgetRequest());
    const harness = makeHarness({ budgetResting: async () => ['fp-1', 'fp-2'] });
    await harness.useCase.startLaneRun(budgetRequest());
    const [expected] = await baseline.attemptRepoStore.listAllAttempts();
    const [attempt] = await harness.attemptRepoStore.listAllAttempts();
    expect(expected?.seatSelection?.seatId).toBe('fp-1');
    expect(attempt?.seatSelection?.seatId).toBe(expected?.seatSelection?.seatId);
  });

  it('a retried start keeps its recorded seat over budget', async () => {
    let resting: readonly string[] = [];
    const budgetResting = vi.fn(async () => resting);
    const harness = makeHarness({ budgetResting });
    harness.failNextRunCreate();
    expect((await harness.useCase.startLaneRun(budgetRequest())).outcome).toBe('incomplete');
    const [first] = await harness.attemptRepoStore.listAllAttempts();
    expect(first?.seatSelection?.seatId).toBe('fp-1');
    resting = ['fp-1'];
    expect((await harness.useCase.startLaneRun(budgetRequest())).outcome).toBe('started');
    expect(harness.briefCalls.at(-1)?.modelAssignment.model).toBe('model-example-1');
    expect(budgetResting).toHaveBeenCalledTimes(1);
    const [after] = await harness.attemptRepoStore.listAllAttempts();
    expect(after?.seatSelection?.seatId).toBe('fp-1');
  });

  it('a rotated start does not read the budget resolver', async () => {
    const commit = {
      commitSeatSelection: vi.fn(async () => ({
        outcome: 'selected' as const,
        role: 'first-pass' as const,
        seatIndex: 0,
        seat: { id: 'fp-1', model: 'model-example-1', tool: 'opencode' },
        ticket: 0,
        availableCount: 2,
      })),
    };
    const budgetResting = vi.fn(async () => ['fp-1']);
    const harness = makeHarness({
      firstPassRotation: {
        enabled: true,
        commit: commit as unknown as NonNullable<StartLaneRunDependencies['firstPassRotation']>['commit'],
      },
      budgetResting,
    });
    const result = await harness.useCase.startLaneRun(budgetRequest(1));
    expect(result.outcome).toBe('started');
    expect(budgetResting).not.toHaveBeenCalled();
    const [attempt] = await harness.attemptRepoStore.listAllAttempts();
    expect(attempt?.seatSelection?.seatId).toBe('fp-1');
  });
});

describe('the conductor draws the seat plan from the installation (SEATDRAW-1)', () => {
  const seat = (id: string, model: string, extra: Record<string, unknown> = {}) => ({
    id,
    tool: 'opencode',
    model,
    costClass: 'paid',
    ...extra,
  });
  const catalogOf = (catalog: unknown) => ({
    readSeatCatalog: () => ({ outcome: 'ok' as const, catalog: catalog as never }),
  });
  const weighted = catalogOf({
    seats: [seat('seat-a', 'minimax-m3.1-flash'), seat('seat-b', 'glm-5.1'), seat('seat-rev-c', 'deepseek-v4')],
    chains: {
      implementer: [
        { seatId: 'seat-a', weight: 3, priority: 0 },
        { seatId: 'seat-b', weight: 1, priority: 0 },
      ],
      reviewer: [{ seatId: 'seat-rev-c' }],
    },
  });
  const noPlanBrief = (workOrderId: string) => briefFixture({ workOrderId, seatPlan: undefined });

  async function drawnFirstSeat(
    seatCatalog: StartLaneRunDependencies['seatCatalog'],
    workOrderId: string,
    tier: 1 | 2 = 2,
  ) {
    const harness = makeHarness({ seatCatalog, workOrder: storedWorkOrder({ id: workOrderId }) });
    const result = await harness.useCase.startLaneRun(requestFixture({ tier, brief: noPlanBrief(workOrderId) }));
    return { harness, result, model: harness.briefCalls[0]?.modelAssignment.model };
  }

  it('honours the weights over many seeds', async () => {
    let seatA = 0;
    const total = 300;
    for (let index = 0; index < total; index += 1) {
      const drawn = await drawnFirstSeat(weighted, 'wo-draw-' + String(index));
      expect(JSON.stringify(drawn.result)).toContain('started');
      seatA += drawn.model === 'minimax-m3.1-flash' ? 1 : 0;
    }
    expect(seatA / total).toBeGreaterThan(0.65);
    expect(seatA / total).toBeLessThan(0.85);
  }, 120_000);

  it('draws the same seat for the same work order, and freezes the drawn plan in the brief', async () => {
    const first = await drawnFirstSeat(weighted, 'wo-same-seed');
    const second = await drawnFirstSeat(weighted, 'wo-same-seed');
    expect(second.model).toBe(first.model);
    expect(first.harness.briefCalls[0]?.seatPlan?.['first-pass']).toHaveLength(2);
  });

  it('never draws an inactive seat', async () => {
    const offA = catalogOf({
      seats: [seat('seat-a', 'minimax-m3.1-flash', { state: 'inactive' }), seat('seat-b', 'glm-5.1'), seat('seat-rev-c', 'deepseek-v4')],
      chains: { implementer: [{ seatId: 'seat-a' }, { seatId: 'seat-b' }], reviewer: [{ seatId: 'seat-rev-c' }] },
    });
    for (let index = 0; index < 40; index += 1) {
      expect((await drawnFirstSeat(offA, 'wo-off-' + String(index))).model).toBe('glm-5.1');
    }
  });

  it.each([
    ['before', -1000, 'started'],
    ['after', 1000, 'refused'],
  ])('judges a seat that is off until a time %s the start at the instant of the start', async (_name, offset, outcome) => {
    const until = new Date(Date.parse(NOW) + offset).toISOString();
    const pausedOnly = catalogOf({
      seats: [seat('seat-a', 'minimax-m3.1-flash', { state: 'inactive', until }), seat('seat-rev-c', 'deepseek-v4')],
      chains: { implementer: [{ seatId: 'seat-a' }], reviewer: [{ seatId: 'seat-rev-c' }] },
    });
    expect((await drawnFirstSeat(pausedOnly, 'wo-until')).result.outcome).toBe(outcome);
  });

  it('pins a Tier 2 start to the first drawn seat of the plan', async () => {
    const drawn = await drawnFirstSeat(weighted, 'wo-pin', 2);
    const plan = drawn.harness.briefCalls[0]?.seatPlan;
    expect(drawn.model).toBe(plan?.['first-pass'][0]?.model);
  });

  it('leaves a brief that carries its own plan exactly as it was', async () => {
    const own = catalogOf({
      seats: [seat('fp-1', 'model-example-1'), seat('fx-1', 'model-example-1'), seat('seat-b', 'glm-5.1')],
      chains: { implementer: [{ seatId: 'seat-b' }] },
    });
    const harness = makeHarness({ seatCatalog: own });
    const result = await harness.useCase.startLaneRun(requestFixture({ brief: briefFixture({ modelAssignment: { ...briefFixture().modelAssignment, variant: 'default' } }) }));
    expect(result.outcome).toBe('started');
    expect(harness.briefCalls[0]?.seatPlan).toEqual(SEAT_PLAN);
  });

  it('refuses with the typed no-seat-plan refusal when the installation has no usable seat, never a throw', async () => {
    const none = catalogOf({ seats: [seat('seat-a', 'minimax-m3.1-flash', { state: 'inactive' })], chains: { implementer: [{ seatId: 'seat-a' }] } });
    const throwing = { readSeatCatalog: () => { throw new Error('boom'); } };
    const unknown = { readSeatCatalog: () => ({ outcome: 'unknown' as const, reason: 'x' }) };
    for (const catalog of [none, throwing, unknown, catalogOf('not an object')]) {
      const drawn = await drawnFirstSeat(catalog, 'wo-none');
      expect(drawn.result).toMatchObject({ outcome: 'refused', reason: 'no-seat-plan' });
      expect(drawn.harness.capacityCalls).toHaveLength(0);
    }
  });

  it('a retry after a catalogue change keeps the seat the first start drew and its stored plan', async () => {
    let current: StartLaneRunDependencies['seatCatalog'] = weighted;
    const live = { readSeatCatalog: () => current!.readSeatCatalog() };
    const harness = makeHarness({ seatCatalog: live, workOrder: storedWorkOrder({ id: 'wo-retry' }) });
    harness.failNextRunCreate();
    const request = requestFixture({ brief: noPlanBrief('wo-retry') });
    await harness.useCase.startLaneRun(request);
    const firstModel = harness.briefCalls[0]?.modelAssignment.model;
    const firstPlan = harness.briefCalls[0]?.seatPlan;
    expect(firstModel).toBeDefined();
    // The installation now offers only the other seat; a redraw would pick it.
    const other = firstModel === 'glm-5.1' ? 'minimax-m3.1-flash' : 'glm-5.1';
    current = catalogOf({
      seats: [seat('seat-x', other), seat('seat-rev-c', 'deepseek-v4')],
      chains: { implementer: [{ seatId: 'seat-x' }], reviewer: [{ seatId: 'seat-rev-c' }] },
    });
    const retried = await harness.useCase.startLaneRun(request);
    expect(JSON.stringify(retried)).toContain('started');
    const last = harness.briefCalls[harness.briefCalls.length - 1];
    expect(last?.modelAssignment.model).toBe(firstModel);
    expect(last?.seatPlan).toEqual(firstPlan);
  });

  /** A start that saved its attempt and then stopped before the run record; the harness offers `later` from then on. */
  async function stoppedAfterAttempt(brief: PrepareBriefPackageRequest, tier: 1 | 2 = 2) {
    let current: StartLaneRunDependencies['seatCatalog'] = weighted;
    const reads = { count: 0 };
    const live = {
      readSeatCatalog: () => {
        reads.count += 1;
        return current!.readSeatCatalog();
      },
    };
    const harness = makeHarness({ seatCatalog: live, workOrder: storedWorkOrder({ id: brief.workOrderId }) });
    harness.failNextRunCreate();
    const request = requestFixture({ tier, brief });
    expect(await harness.useCase.startLaneRun(request)).toMatchObject({ outcome: 'incomplete', step: 'run' });
    current = catalogOf({
      seats: [seat('seat-x', 'qwen-4'), seat('seat-a', 'minimax-m3.1-flash'), seat('seat-rev-c', 'deepseek-v4')],
      chains: { implementer: [{ seatId: 'seat-x' }], reviewer: [{ seatId: 'seat-rev-c' }] },
    });
    const saved = await harness.attemptRepoStore.findAttemptById(ATTEMPT_ID);
    return { harness, request, saved: saved!, reads };
  }
  const planOfOneSeat = (id: string, model: string) => ({
    version: 1 as const,
    'first-pass': [{ id, model, tool: 'opencode' }],
    fix: [{ id, model, tool: 'opencode' }],
    review: [],
  });

  it('a retry whose brief names another catalogue-valid plan is refused and leaves the saved attempt alone', async () => {
    const { harness, request, saved } = await stoppedAfterAttempt(noPlanBrief('wo-other-plan'));
    const briefs = harness.briefCalls.length;
    const other = briefFixture({
      workOrderId: 'wo-other-plan',
      seatPlan: planOfOneSeat('seat-a', 'minimax-m3.1-flash'),
      modelAssignment: { ...briefFixture().modelAssignment, model: 'minimax-m3.1-flash' },
    });
    expect(await harness.useCase.startLaneRun({ ...request, brief: other })).toEqual({
      outcome: 'refused',
      reason: 'no-seat-plan',
      detail: 'the brief names another seat plan than the saved attempt',
    });
    expect(harness.briefCalls).toHaveLength(briefs);
    expect(await harness.attemptRepoStore.findAttemptById(ATTEMPT_ID)).toEqual(saved);
    // The saved plan itself, named or not, still continues the start.
    const named = { ...request, brief: { ...request.brief, seatPlan: saved.seatPlan! } };
    expect(await harness.useCase.startLaneRun(named)).toMatchObject({ outcome: 'started' });
  });

  it('a retry whose brief carries a value that is no seat plan is refused, never a throw, and leaves the saved attempt alone', async () => {
    const { harness, request, saved } = await stoppedAfterAttempt(noPlanBrief('wo-bad-plan'));
    const brief = { ...request.brief, seatPlan: { version: 9 } as never };
    expect(await harness.useCase.startLaneRun({ ...request, brief })).toEqual({ outcome: 'refused', reason: 'no-seat-plan' });
    expect(await harness.attemptRepoStore.findAttemptById(ATTEMPT_ID)).toEqual(saved);
  });

  it('a failed read of the saved attempt refuses before any draw or write, and the same ids then continue', async () => {
    const { harness, request, saved, reads } = await stoppedAfterAttempt(noPlanBrief('wo-unreadable'));
    const before = { steps: [...harness.stepLog], reads: reads.count };
    const find = vi.spyOn(harness.attemptRepoStore, 'findAttemptById').mockRejectedValueOnce(new Error('example read failure'));
    expect(await harness.useCase.startLaneRun(request)).toEqual({ outcome: 'refused', reason: 'attempt-unreadable' });
    expect(harness.stepLog).toEqual(before.steps);
    expect(reads.count).toBe(before.reads);
    find.mockRestore();
    expect(await harness.useCase.startLaneRun(request)).toMatchObject({ outcome: 'started' });
    expect(harness.briefCalls.at(-1)?.seatPlan).toEqual(saved.seatPlan);
  });

  const NO_PLAN = 'the saved attempt has no seat plan; abandon this start and start again with new ids';
  const NO_SEAT = 'the saved attempt names no seat of its plan; abandon this start and start again with new ids';
  it.each([
    ['a null plan', { seatPlan: null }, { reason: 'no-seat-plan', detail: NO_PLAN }],
    ['an absent plan', { seatPlan: undefined }, { reason: 'no-seat-plan', detail: NO_PLAN }],
    ['a value that is no plan', { seatPlan: { version: 9 } }, { reason: 'attempt-unreadable' }],
    ['no selection', { seatSelection: null }, { reason: 'no-seat-plan', detail: NO_SEAT }],
    ['a selection past the end of its plan', { seatSelection: { role: 'first-pass', seatIndex: 99, seatId: 'seat-a', model: 'm', tool: 'opencode', variant: null, agent: null } }, { reason: 'no-seat-plan', detail: NO_SEAT }],
    ['a selection of a seat outside its plan', { seatSelection: { role: 'first-pass', seatIndex: 0, seatId: 'seat-gone', model: 'm', tool: 'opencode', variant: null, agent: null } }, { reason: 'no-seat-plan', detail: NO_SEAT }],
  ] as const)('a saved attempt with %s is refused with no reserve and no write, with or without a plan in the brief', async (_name, change, refusal) => {
    const { harness, request, saved, reads } = await stoppedAfterAttempt(noPlanBrief('wo-planless'));
    vi.spyOn(harness.attemptRepoStore, 'findAttemptById').mockResolvedValue({ ...saved, ...change } as unknown as AttemptRecord);
    const before = { steps: harness.stepLog.length, reads: reads.count };
    const named = { ...request, brief: { ...request.brief, seatPlan: saved.seatPlan!, modelAssignment: harness.briefCalls[0]!.modelAssignment } };
    for (const retry of [request, named]) {
      expect(await harness.useCase.startLaneRun(retry)).toEqual({ outcome: 'refused', ...refusal });
    }
    expect(harness.stepLog).toHaveLength(before.steps);
    expect(reads.count).toBe(before.reads);
  });

  it('a saved attempt without a plan is replaced by abandoning it and starting with new ids', async () => {
    const { harness, request, saved } = await stoppedAfterAttempt(noPlanBrief('wo-replace'));
    await harness.attemptRepoStore.saveAttempt({ ...saved, revision: (saved.revision ?? 0) + 1, seatPlan: null });
    expect(await harness.useCase.startLaneRun(request)).toMatchObject({ outcome: 'refused', reason: 'no-seat-plan' });
    const { runId, attemptId } = request;
    expect(await harness.useCase.abandonStart({ runId, attemptId, nowIso: LATER })).toEqual({ outcome: 'abandoned', capacity: 'released', attemptCancelled: true });
    const next = { ...request, runId: 'run-01JB0000000000000000000001', attemptId: 'attempt-example-2', nowIso: LATER };
    expect(await harness.useCase.startLaneRun(next)).toMatchObject({ outcome: 'started', attemptId: 'attempt-example-2' });
  });

  it('a retry reads the saved attempt once, and a record changed meanwhile is never started', async () => {
    const steady = await stoppedAfterAttempt(noPlanBrief('wo-one-read'));
    const find = vi.spyOn(steady.harness.attemptRepoStore, 'findAttemptById');
    expect(await steady.harness.useCase.startLaneRun(steady.request)).toMatchObject({ outcome: 'started' });
    expect(find).toHaveBeenCalledTimes(1);

    const { harness, request, saved } = await stoppedAfterAttempt(noPlanBrief('wo-changed'));
    const read = harness.attemptRepoStore.findAttemptById.bind(harness.attemptRepoStore);
    vi.spyOn(harness.attemptRepoStore, 'findAttemptById').mockImplementationOnce(async (id) => {
      const snapshot = await read(id);
      await harness.attemptRepoStore.saveAttempt({ ...saved, revision: (saved.revision ?? 0) + 1, state: 'cancelled' });
      return snapshot;
    });
    expect(await harness.useCase.startLaneRun(request)).toMatchObject({ outcome: 'incomplete', step: 'attempt', reason: 'attempt-save-failed' });
    expect(await harness.runRepoStore.get(RUN_ID)).toBeNull();
  });

  it('an unreadable attempt is the typed refusal after completion and on abandon too, with nothing released', async () => {
    const { harness, request } = await stoppedAfterAttempt(noPlanBrief('wo-unreadable-2'));
    const { runId, attemptId } = request;
    const fail = () => vi.spyOn(harness.attemptRepoStore, 'findAttemptById').mockRejectedValueOnce(new Error('example read failure'));
    const refused = { outcome: 'refused', reason: 'attempt-unreadable' };
    fail();
    expect(await harness.useCase.abandonStart({ runId, attemptId, nowIso: LATER })).toEqual(refused);
    expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(true);
    expect(await harness.useCase.startLaneRun(request)).toMatchObject({ outcome: 'started' });
    fail();
    expect(await harness.useCase.startLaneRun(request)).toEqual(refused);
  });

  it('reads neither the saved attempt nor the catalogue while halted', async () => {
    const readSeatCatalog = vi.fn(weighted.readSeatCatalog);
    const halt = { read: async () => { throw new Error('example halt read failure'); } } as unknown as ConductorHaltPort;
    const harness = makeHarness({ halt, seatCatalog: { readSeatCatalog }, workOrder: storedWorkOrder({ id: 'wo-halted' }) });
    const find = vi.spyOn(harness.attemptRepoStore, 'findAttemptById');
    expect(await harness.useCase.startLaneRun(requestFixture({ brief: noPlanBrief('wo-halted') }))).toEqual({ outcome: 'refused', reason: 'halted' });
    expect(find).not.toHaveBeenCalled();
    expect(readSeatCatalog).not.toHaveBeenCalled();
  });

  it('a start that stopped before its attempt was saved draws anew, and brief, attempt and reservation agree', async () => {
    let current: StartLaneRunDependencies['seatCatalog'] = weighted;
    const harness = makeHarness({ seatCatalog: { readSeatCatalog: () => current!.readSeatCatalog() }, workOrder: storedWorkOrder({ id: 'wo-early' }) });
    harness.failNextAttemptSave();
    const request = requestFixture({ brief: noPlanBrief('wo-early') });
    expect(await harness.useCase.startLaneRun(request)).toMatchObject({ outcome: 'incomplete', step: 'attempt' });
    expect(await heldFor(harness.executionJournal, ATTEMPT_ID)).toBe(true);
    // The installation now offers a seat of the other tool: the slot held for the first tool does not fit it.
    current = catalogOf({
      seats: [seat('seat-agy', 'qwen-4', { tool: 'agy' }), seat('seat-rev-c', 'deepseek-v4')],
      chains: { implementer: [{ seatId: 'seat-agy' }], reviewer: [{ seatId: 'seat-rev-c' }] },
    });
    harness.setCapacityAnswer({ outcome: 'reserved', hostName: HOST_NAME, hostKind: 'agy', worktreePath: WORKTREE_PATH, transport: 'local', sshAlias: null, port: null });
    expect(await harness.useCase.startLaneRun(request)).toMatchObject({ outcome: 'started' });
    expect(harness.capacityCalls.map((call) => call.seatTool)).toEqual(['opencode', 'agy']);
    const attempt = await harness.attemptRepoStore.findAttemptById(ATTEMPT_ID);
    expect(attempt?.seatSelection?.seatId).toBe('seat-agy');
    expect(attempt?.runner?.kind).toBe('agy');
    expect(harness.briefCalls.at(-1)?.modelAssignment).toMatchObject({ model: 'qwen-4', seatTool: 'agy' });
    expect(harness.briefCalls.at(-1)?.seatPlan).toEqual(attempt?.seatPlan);
    const held = (await harness.executionJournal.listActiveReservations()).filter((entry) => entry.attemptId === ATTEMPT_ID && entry.held);
    expect(held.map((entry) => entry.hostKind)).toEqual(['agy']);
  });

  it('a resume of a completed start draws nothing: the same ids answer started and the saved plan stands', async () => {
    const { harness, request, saved, reads } = await stoppedAfterAttempt(noPlanBrief('wo-resume'));
    expect(await harness.useCase.startLaneRun(request)).toMatchObject({ outcome: 'started' });
    const before = { steps: harness.stepLog.length, reads: reads.count };
    expect(await harness.useCase.startLaneRun({ ...request, nowIso: LATER })).toMatchObject({ outcome: 'started' });
    expect(harness.stepLog).toHaveLength(before.steps);
    expect(reads.count).toBe(before.reads);
    const attempt = await harness.attemptRepoStore.findAttemptById(ATTEMPT_ID);
    expect(attempt?.seatPlan).toEqual(saved.seatPlan);
    expect(attempt?.seatSelection).toEqual(saved.seatSelection);
  });

  it('keeps the family rule on the drawn plan: a reviewer sharing the implementer family is refused', async () => {
    const shared = catalogOf({
      seats: [seat('seat-a', 'minimax-m3.1-flash'), seat('seat-rev-a', 'minimax-m3-pro')],
      chains: { implementer: [{ seatId: 'seat-a' }], reviewer: [{ seatId: 'seat-rev-a' }] },
    });
    const drawn = await drawnFirstSeat(shared, 'wo-family');
    expect(drawn.result).toMatchObject({ outcome: 'incomplete', step: 'brief' });
    expect(JSON.stringify(drawn.result)).toContain('shares a model family');
    expect(drawn.harness.worktreeCalls).toHaveLength(0);
  });
});

describe('StartLaneRunUseCase on a red base branch', () => {
  it('holds a new start as base-red before it takes a ticket or a slot or writes anything', async () => {
    const asked: unknown[] = [];
    const commit = { commitSeatSelection: vi.fn() };
    const harness = makeHarness({
      workOrder: storedWorkOrder({ baseBranch: 'chain/example' }),
      firstPassRotation: { enabled: true, commit },
      baseBranchCi: async (request) => {
        asked.push(request);
        return 'red';
      },
    });
    expect(await harness.useCase.startLaneRun(requestFixture())).toEqual({ outcome: 'no-capacity', reason: 'base-red' });
    expect(asked).toEqual([{ repository: 'repo-example-1', baseBranch: 'chain/example' }]);
    expect(commit.commitSeatSelection).not.toHaveBeenCalled();
    expect(harness.stepLog).toEqual([]);
  });

  it.each([
    ['green', async () => 'green' as const],
    ['pending', async () => 'pending' as const],
    ['unknown', async () => 'unknown' as const],
    ['a failed read', async () => Promise.reject(new Error('forge failure'))],
  ])('starts on %s', async (_label, baseBranchCi) => {
    const harness = makeHarness({ baseBranchCi });
    expect(await harness.useCase.startLaneRun(requestFixture())).toMatchObject({ outcome: 'started' });
  });

  it.each([
    ['holds its reservation', (harness: ReturnType<typeof makeHarness>) => harness.setWorktreeAnswers([{ outcome: 'refused', reason: 'git-refused' }])],
    ['saved its first attempt', (harness: ReturnType<typeof makeHarness>) => harness.failNextRunCreate()],
  ])('does not ask for a start that already %s', async (_label, interrupt) => {
    let state: 'green' | 'red' = 'green';
    const baseBranchCi = vi.fn(async () => state);
    const harness = makeHarness({ baseBranchCi });
    interrupt(harness);
    expect(await harness.useCase.startLaneRun(requestFixture())).toMatchObject({ outcome: 'incomplete' });
    state = 'red';
    expect(await harness.useCase.startLaneRun(requestFixture({ nowIso: LATER }))).toMatchObject({ outcome: 'started' });
    expect(baseBranchCi).toHaveBeenCalledTimes(1);
  });
});
