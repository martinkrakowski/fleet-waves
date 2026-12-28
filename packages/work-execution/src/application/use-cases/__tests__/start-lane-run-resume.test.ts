// Salvage-resume execution path of `StartLaneRunUseCase`: the pre-read
// idempotency journal decision, capacity-before-intent order, worktree
// checkout of an existing conductor branch, fix attempt 1 and run persistence.
// Every store is an in-memory fake except the run journal, which is the real
// in-memory adapter so every appended entry passes the journal's own rules.
// No runner, no subprocess, no network.

import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import { StartLaneRunUseCase, validateResumeEntry } from '../StartLaneRunUseCase.use-case.js';
import type { StartLaneRunDependencies } from '../StartLaneRunUseCase.use-case.js';
import type { StartLaneRunRequest, StartLaneRunResult } from '../../ports/in/StartLaneRunPort.in-port.js';
import { simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';
import {
  computeStartResumeRequestDigest,
  findOpenStartResumeKeysForRun,
} from '../start-lane-run-resume-guard.js';
import type { StartResumeRequestDigest } from '../start-lane-run-resume-guard.js';
import type { PrepareBriefPackageRequest } from '../../ports/in/PrepareBriefPackagePort.in-port.js';
import type { PrepareBriefPackageUseCaseRequest } from '../PrepareBriefPackageUseCase.use-case.js';
import type { AttemptRecord, CapacityReservationRecord, WorkOrderRecord } from '../../../domain/execution-records.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import type { StartIncompleteFact } from '../../../domain/start-incomplete-fact.js';
import type {
  CheckoutExistingBranchWorktreeRequest,
  CheckoutExistingBranchWorktreeResult,
} from '../../ports/out/WorkspacePort.out-port.js';
import type {
  LaneRunFirstReservationRequest,
  LaneRunFirstReservationResult,
} from '../../ports/out/LaneRunStartCapacityPort.out-port.js';
import { laneRunStartResumeKey } from '../../../domain/lane-run-keys.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';

const RUN_ID = 'run-01JB0000000000000000000001';
const OLD_RUN_ID = 'run-01JB0000000000000000000000';
const OTHER_RUN_ID = 'run-01JB0000000000000000000002';
const ATTEMPT_ID = 'attempt-salvage-1';
const OTHER_ATTEMPT_ID = 'attempt-salvage-other';
const NOW = '2026-10-28T10:00:00.000Z';
const LATER = '2026-10-28T10:01:00.000Z';
const FROM_HEAD = 'a'.repeat(40);
const MAIN_TIP = 'b'.repeat(40);
const FROM_BRANCH = 'fleet/' + OLD_RUN_ID;
const RESCUE_BRANCH = 'fleet/rescue-branch-1';
const HOST_NAME = 'lane-salvage';
const CLONE_PATH = '/fleet-salvage/clone';
const WORKTREE_PATH = '/fleet-salvage/worktrees/' + RUN_ID;
const WORK_ORDER_ID = 'wo-salvage-1';
const PROJECT_ID = 'project-salvage-1';
const REPOSITORY = 'https://example.invalid/salvage.git';
const PLAIN_HANDOVER = '# Handover\n\nContinue from the failing gate.\n';
const ENTRY_ID_PREFIX = '01JB' + '0'.repeat(20);
/** Seed ids live far from the ids minted during a start. */
const SEED_ID_PREFIX = '01J' + '9'.repeat(22);

const DIGEST = simpleDeterministicHexDigest;

const SEAT_PLAN = {
  version: 1 as const,
  'first-pass': [{ id: 'fp-1', model: 'model-first', tool: 'opencode' }],
  fix: [
    { id: 'fx-1', model: 'model-fix-1', tool: 'opencode', variant: 'low' },
    { id: 'fx-2', model: 'model-fix-2', tool: 'opencode' },
  ],
  review: [],
};

function briefFixture(overrides: Record<string, unknown> = {}): PrepareBriefPackageRequest {
  return {
    workOrderId: WORK_ORDER_ID,
    projectId: PROJECT_ID,
    taskId: 'task-salvage-1',
    laneId: 'lane-salvage-1',
    repository: REPOSITORY,
    baseCommit: FROM_HEAD,
    policyRevision: 'fleet-v2-policy-2026-10-29',
    modelAssignment: {
      model: 'model-fix-1',
      variant: 'low',
      fallbackModel: 'model-fallback',
      seatTool: 'opencode',
    },
    proseMarkdown: '# Task\n\nOriginal lane brief.\n',
    independentReviewer: 'reviewer-independent',
    ownedPaths: ['packages/work-execution/src/application/use-cases'],
    allowedPathPrefixes: ['packages/work-execution/src/application/use-cases'],
    permissions: [],
    acceptanceChecks: [],
    acceptanceSpec: {
      commitRequired: true,
      diffCheck: true,
      commands: [{ argv: ['node', '--eval', 'process.exit(0)'] }],
    },
    seatPlan: SEAT_PLAN,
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
  } as PrepareBriefPackageRequest;
}

function requestFixture(overrides: Record<string, unknown> = {}): StartLaneRunRequest {
  return {
    runId: RUN_ID,
    attemptId: ATTEMPT_ID,
    tier: 2,
    runPolicyRevision: 'fleet-v2-policy-2026-10-29',
    brief: briefFixture(),
    nowIso: NOW,
    resume: {
      fromBranch: FROM_BRANCH,
      fromHead: FROM_HEAD,
      handover: { status: 'read', markdown: PLAIN_HANDOVER },
    },
    ...overrides,
  };
}

function workOrderFixture(overrides: Partial<WorkOrderRecord> = {}): WorkOrderRecord {
  return {
    id: WORK_ORDER_ID,
    projectId: PROJECT_ID,
    taskId: 'task-salvage-1',
    laneId: 'lane-salvage-1',
    repository: REPOSITORY,
    baseCommit: MAIN_TIP,
    ownedPaths: ['packages/work-execution/src/application/use-cases'],
    policyRevision: 'fleet-v2-policy-2026-10-29',
    prerequisiteWorkOrderIds: [],
    state: 'approved',
    revision: 1,
    createdAtIso: NOW,
    updatedAtIso: NOW,
    ...overrides,
  };
}

function stoppedRunFixture(overrides: Partial<LaneRunRecord> = {}): LaneRunRecord {
  return {
    version: 1,
    runId: OLD_RUN_ID,
    workOrderId: WORK_ORDER_ID,
    tier: 2,
    seatPlanRef: 'c'.repeat(64),
    cursors: { 'first-pass': null, fix: null, review: null },
    round: 0,
    attemptIds: ['attempt-old-1'],
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 3,
    runPolicyRevision: 'fleet-v2-policy-2026-10-29',
    branchName: FROM_BRANCH,
    baseBranch: 'main',
    ...overrides,
  };
}

function newRunFixture(overrides: Partial<LaneRunRecord> = {}): LaneRunRecord {
  return {
    ...stoppedRunFixture(),
    runId: RUN_ID,
    attemptIds: [ATTEMPT_ID],
    revision: 1,
    branchName: branchForNewRun(),
    ...overrides,
  };
}

function branchForNewRun(): string {
  return 'fleet/' + RUN_ID;
}

function attemptFixture(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: ATTEMPT_ID,
    workOrderId: WORK_ORDER_ID,
    kind: 'fix',
    fixNumber: 1,
    priorAttemptId: null,
    resumedFromHead: FROM_HEAD,
    worktreePath: WORKTREE_PATH,
    baseCommit: MAIN_TIP,
    state: 'intent-recorded',
    outcome: null,
    briefDigest: 'd'.repeat(64),
    briefPackagePath: WORKTREE_PATH + '/brief.md',
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
    seatPlan: SEAT_PLAN,
    seatSelection: {
      role: 'fix',
      seatIndex: 0,
      seatId: 'fx-1',
      model: 'model-fix-1',
      tool: 'opencode',
      variant: 'low',
      agent: null,
    },
    reviewerSeat: null,
    runner: {
      kind: 'opencode',
      hostName: HOST_NAME,
      host: null,
      remotePort: 4001,
      agent: null,
      model: null,
      variant: null,
    },
    createdAtIso: NOW,
    updatedAtIso: NOW,
    ...overrides,
  };
}

function baseEntry(entryId: string, overrides: Partial<LaneRunJournalEntryRecord> = {}): LaneRunJournalEntryRecord {
  return {
    version: 1,
    entryId,
    kind: 'conduct',
    key: null,
    runId: OLD_RUN_ID,
    recordedAtIso: NOW,
    mode: null,
    expectedRevision: null,
    mintedId: null,
    outcome: null,
    reasonCode: null,
    detail: null,
    grantId: null,
    state: 'stopped',
    ...overrides,
  };
}

function resumeKey(ordinal: number): string {
  const key = laneRunStartResumeKey(DIGEST(FROM_BRANCH).slice(0, 12), FROM_HEAD.slice(0, 12), ordinal);
  if (!key.ok) {
    throw new Error('test fixture: start-resume key refused');
  }
  return key.key;
}

function digestsFor(request: StartLaneRunRequest): StartResumeRequestDigest {
  const deps = {
    isProxy: types.isProxy,
    salvageResume: { enabled: true },
    computeDigest: DIGEST,
  } as unknown as StartLaneRunDependencies;
  const entry = validateResumeEntry(request, deps);
  if (!entry.ok) {
    throw new Error('test fixture: resume entry refused');
  }
  const resume = entry.value.resume;
  return computeStartResumeRequestDigest(
    {
      runId: request.runId,
      attemptId: request.attemptId,
      tier: request.tier,
      runPolicyRevision: request.runPolicyRevision,
      fromBranch: resume.fromBranch,
      fromHead: resume.fromHead,
      composedHandover: entry.value.handoverBrief,
      canonicalBriefDigest: DIGEST(JSON.stringify(entry.value.request.brief)),
    },
    DIGEST,
  );
}

interface HarnessState {
  runs: LaneRunRecord[];
  workOrder: WorkOrderRecord | null;
  attempts: Map<string, AttemptRecord>;
  reservations: CapacityReservationRecord[];
  released: string[];
  appended: LaneRunJournalEntryRecord[];
  incompleteFacts: StartIncompleteFact[];
  prepareCalls: PrepareBriefPackageUseCaseRequest[];
  checkoutCalls: CheckoutExistingBranchWorktreeRequest[];
  reserveCalls: LaneRunFirstReservationRequest[];
  journalReadFails: 'none' | 'forRun' | 'forKey';
  journalAppendFails: boolean;
  /** Fail only the closing result append of a keyed intent. */
  failClosingAppend: boolean;
  checkoutResult: CheckoutExistingBranchWorktreeResult | 'throw' | 'absent' | undefined;
  reserveResult: LaneRunFirstReservationResult | 'throw' | undefined;
  failBrief: boolean;
  failAttemptSave: boolean;
  failRunCreate: boolean;
  failWorkOrderRead: boolean;
  /** Seed a competing intent for ordinal 0 during the first reserve (a TOCTOU race). */
  raceIntentDuringReserve: boolean;
  closeOrderAfterRunCreate: boolean;
}

interface Harness {
  readonly useCase: StartLaneRunUseCase;
  readonly deps: StartLaneRunDependencies;
  readonly journal: LaneRunJournalAdapter;
  readonly state: HarnessState;
  readonly start: (overrides?: Record<string, unknown>) => Promise<StartLaneRunResult>;
  readonly appendEntry: (entry: LaneRunJournalEntryRecord) => Promise<void>;
  readonly openKeys: () => Promise<readonly string[]>;
  readonly entriesForKey: (key: string) => Promise<readonly LaneRunJournalEntryRecord[]>;
}

async function harness(options: {
  readonly runs?: readonly LaneRunRecord[];
  readonly workOrder?: WorkOrderRecord | null;
  readonly attempts?: readonly AttemptRecord[];
  readonly runEntries?: readonly LaneRunJournalEntryRecord[];
  readonly withoutJournalAppend?: boolean;
  readonly freeSeatBar?: StartLaneRunDependencies['freeSeatBar'];
} = {}): Promise<Harness> {
  const journal = new LaneRunJournalAdapter();
  let minted = 0;
  const newEntryId = () => {
    minted += 1;
    return ENTRY_ID_PREFIX + String(minted).padStart(2, '0');
  };
  const state: HarnessState = {
    runs: [...(options.runs ?? [])],
    workOrder: options.workOrder === undefined ? workOrderFixture() : options.workOrder,
    attempts: new Map((options.attempts ?? []).map((attempt) => [attempt.id, attempt])),
    reservations: [],
    released: [],
    appended: [],
    incompleteFacts: [],
    prepareCalls: [],
    checkoutCalls: [],
    reserveCalls: [],
    journalReadFails: 'none',
    journalAppendFails: false,
    failClosingAppend: false,
    checkoutResult: undefined,
    reserveResult: undefined,
    failBrief: false,
    failAttemptSave: false,
    failRunCreate: false,
    failWorkOrderRead: false,
    raceIntentDuringReserve: false,
    closeOrderAfterRunCreate: false,
  };
  const appendEntry = async (entry: LaneRunJournalEntryRecord): Promise<void> => {
    const result = await journal.append(entry);
    if (result.outcome !== 'appended') {
      throw new Error(`test fixture: journal seed refused: ${result.reason}`);
    }
    state.appended.push(result.entry);
  };
  await appendEntry(baseEntry(SEED_ID_PREFIX + '0', { runId: OLD_RUN_ID, state: 'stopped' }));
  for (const entry of options.runEntries ?? []) {
    await appendEntry(entry);
  }
  const deps = {
    isProxy: types.isProxy,
    salvageResume: { enabled: true },
    computeDigest: DIGEST,
    halt: { read: async () => ({ state: 'clear', record: null }) },
    workOrderRepo: {
      findWorkOrderById: async () => {
        if (state.failWorkOrderRead) {
          throw new Error('work order store crashed');
        }
        return state.workOrder;
      },
    },
    profileRead: {
      readProjectProfile: async () => ({
        projectId: PROJECT_ID,
        status: 'active' as const,
        repository: REPOSITORY,
        clones: { [HOST_NAME]: { path: CLONE_PATH, worktreeRoot: '/fleet-salvage/worktrees' } },
        gateProcedures: [],
        revision: 1,
      }),
    },
    runRepo: {
      get: async (runId: string) => state.runs.find((run) => run.runId === runId) ?? null,
      list: async () => state.runs,
      create: async (record: LaneRunRecord) => {
        if (state.failRunCreate) {
          throw new Error('run store crashed');
        }
        if (state.runs.some((run) => run.runId === record.runId)) {
          return { outcome: 'refused', reason: 'run-exists' };
        }
        const created = record as LaneRunRecord;
        state.runs.push(created);
        if (state.closeOrderAfterRunCreate) {
          state.workOrder = workOrderFixture({ state: 'stopped' });
        }
        return { outcome: 'saved', record: created };
      },
    },
    attemptRepo: {
      findAttemptById: async (id: string) => state.attempts.get(id) ?? null,
      saveAttempt: async (record: AttemptRecord) => {
        if (state.failAttemptSave) {
          throw new Error('attempt store crashed');
        }
        state.attempts.set(record.id, record);
      },
    },
    capacity: {
      hostServesProject: () => ({ serves: true }),
      reserveFirst: async (request: LaneRunFirstReservationRequest) => {
        state.reserveCalls.push(request);
        if (state.reservations.some((reservation) => reservation.attemptId === request.attemptId && reservation.held)) {
          return { outcome: 'refused', reason: 'reserve-refused' };
        }
        if (state.raceIntentDuringReserve) {
          state.raceIntentDuringReserve = false;
          const digest = digestsFor(requestFixture());
          await appendEntry(
            intentEntry(newEntryId(), resumeKey(0), RUN_ID, 'req:' + digest.requestDigest, {
              recordedAtIso: NOW,
            }),
          );
        }
        if (state.reserveResult === 'throw') {
          throw new Error('capacity crashed');
        }
        if (state.reserveResult !== undefined) {
          return state.reserveResult;
        }
        const slotIndex = state.reservations.length;
        const reservation: CapacityReservationRecord = {
          id: 'res-' + String(slotIndex),
          attemptId: request.attemptId,
          workOrderId: request.workOrderId,
          hostName: HOST_NAME,
          hostKind: 'opencode',
          worktreePath: WORKTREE_PATH,
          transport: 'local',
          sshAlias: null,
          port: 4001 + slotIndex,
          slotIndex,
          reservedAtIso: NOW,
          held: true,
          hostId: HOST_NAME,
          seatTool: 'opencode',
          releasedAtIso: null,
        };
        state.reservations.push(reservation);
        return {
          outcome: 'reserved',
          hostName: HOST_NAME,
          hostKind: 'opencode',
          worktreePath: WORKTREE_PATH,
          transport: 'local',
          sshAlias: null,
          port: reservation.port,
        };
      },
    },
    executionJournal: {
      listActiveReservations: async () => state.reservations,
      refreshCapacityReservationIfHeld: async (request: {
        attemptId: string;
        reservationId: string;
        observedReservedAtIso: string;
        refreshedAtIso: string;
      }) => {
        const held = state.reservations.find(
          (reservation) => reservation.attemptId === request.attemptId && reservation.held,
        );
        if (held === undefined) {
          return { outcome: 'not-held' };
        }
        if (held.id !== request.reservationId || held.reservedAtIso !== request.observedReservedAtIso) {
          return { outcome: 'changed' };
        }
        const refreshed = { ...held, reservedAtIso: request.refreshedAtIso };
        state.reservations[state.reservations.indexOf(held)] = refreshed;
        return { outcome: 'refreshed', reservation: refreshed };
      },
      releaseCapacityReservation: async (attemptId: string) => {
        state.released.push(attemptId);
        state.reservations = state.reservations.map((reservation) =>
          reservation.attemptId === attemptId && reservation.held
            ? { ...reservation, held: false, releasedAtIso: NOW }
            : reservation,
        );
        return true;
      },
      appendStartIncomplete: async (fact: StartIncompleteFact) => {
        state.incompleteFacts.push(fact);
      },
    },
    workspace: {
      prepareLaneWorktree: async () => {
        throw new Error('normal worktree prepare must not run');
      },
      resolveBaseTip: async () => ({ outcome: 'resolved', tip: MAIN_TIP }),
      checkoutExistingBranchWorktree: async (request: CheckoutExistingBranchWorktreeRequest) => {
        state.checkoutCalls.push(request);
        if (state.checkoutResult === 'absent') {
          return undefined as never;
        }
        if (state.checkoutResult === 'throw') {
          throw new Error('checkout crashed');
        }
        return state.checkoutResult ?? { outcome: 'prepared' };
      },
    },
    prepareBrief: {
      prepareBriefPackage: async (request: PrepareBriefPackageUseCaseRequest) => {
        state.prepareCalls.push(request);
        if (state.failBrief) {
          throw new Error('brief crashed');
        }
        return {
          outcome: 'prepared',
          prepared: {
            attemptId: request.attemptId,
            briefDigest: 'd'.repeat(64),
            prosePath: WORKTREE_PATH + '/brief.md',
            manifestPath: WORKTREE_PATH + '/manifest.json',
            selectedKnowledgeVersions: [],
          },
        };
      },
      previewBriefPackage: async () => {
        throw new Error('not reached in these tests');
      },
    },
    cancelPreparedAttempt: {
      cancelPreparedAttempt: async () => ({
        outcome: 'cancelled',
        capacity: 'released',
        attemptCancelled: true,
      }),
    },
    runJournal: {
      listForRun: async (runId: string) => {
        if (state.journalReadFails === 'forRun') {
          throw new Error('journal read failed');
        }
        return journal.listForRun(runId);
      },
      listForRuns: async (runIds: readonly string[]) => journalsForRunsStub(journal, runIds),
      listForKey: async (key: string) => {
        if (state.journalReadFails === 'forKey') {
          throw new Error('keyed journal read failed');
        }
        return journal.listForKey(key);
      },
      ...(options.withoutJournalAppend === true
        ? {}
        : {
            append: async (entry: LaneRunJournalEntryRecord) => {
              if (state.journalAppendFails) {
                throw new Error('journal append failed');
              }
              if (state.failClosingAppend && entry.kind === 'result') {
                throw new Error('closing append failed');
              }
              return await journal.append(entry);
            },
          }),
    },
    ...(options.withoutJournalAppend === true ? {} : { newEntryId }),
    ...(options.freeSeatBar === undefined ? {} : { freeSeatBar: options.freeSeatBar }),
  } as unknown as StartLaneRunDependencies;
  const useCase = new StartLaneRunUseCase(deps);
  return {
    useCase,
    deps,
    journal,
    state,
    start: async (overrides = {}) => await useCase.startLaneRun(requestFixture(overrides)),
    appendEntry,
    openKeys: async () => findOpenStartResumeKeysForRun(await journal.listForRun(RUN_ID)),
    entriesForKey: async (key) => await journal.listForKey(key),
  };
}

async function journalsForRunsStub(
  journal: LaneRunJournalAdapter,
  runIds: readonly string[],
): Promise<ReadonlyMap<string, readonly LaneRunJournalEntryRecord[]>> {
  const entries = await Promise.all(runIds.map((runId) => journal.listForRun(runId)));
  return new Map(runIds.map((runId, index) => [runId, entries[index] ?? []]));
}

function intentEntry(
  entryId: string,
  key: string,
  runId: string,
  mintedId: string,
  overrides: Partial<LaneRunJournalEntryRecord> = {},
): LaneRunJournalEntryRecord {
  return baseEntry(entryId, {
    kind: 'intent',
    key,
    runId,
    mintedId,
    state: null,
    ...overrides,
  });
}

function resultEntry(
  entryId: string,
  key: string,
  runId: string,
  outcome: LaneRunJournalEntryRecord['outcome'],
  reasonCode: string,
  overrides: Partial<LaneRunJournalEntryRecord> = {},
): LaneRunJournalEntryRecord {
  return baseEntry(entryId, {
    kind: 'result',
    key,
    runId,
    outcome,
    reasonCode,
    state: null,
    ...overrides,
  });
}

describe('StartLaneRunUseCase salvage-resume execution', () => {
  it('starts a salvage run on an existing conductor branch, preserves the stopped run, and records fix attempt 1', async () => {
    const stopped = stoppedRunFixture();
    const h = await harness({ runs: [stopped] });
    const result = await h.start();
    expect(result).toEqual({
      outcome: 'started',
      runId: RUN_ID,
      attemptId: ATTEMPT_ID,
      hostName: HOST_NAME,
      worktreePath: WORKTREE_PATH,
    });
    // The stopped run that owned the branch is untouched.
    expect(h.state.runs.find((run) => run.runId === OLD_RUN_ID)).toEqual(stopped);
    const created = h.state.runs.find((run) => run.runId === RUN_ID);
    expect(created?.branchName).toBe(FROM_BRANCH);
    expect(created?.resumedFromRunId).toBe(OLD_RUN_ID);
    expect(created?.attemptIds).toEqual([ATTEMPT_ID]);
    const attempt = h.state.attempts.get(ATTEMPT_ID);
    expect(attempt?.kind).toBe('fix');
    expect(attempt?.fixNumber).toBe(1);
    expect(attempt?.priorAttemptId).toBeNull();
    expect(attempt?.resumedFromHead).toBe(FROM_HEAD);
    expect(attempt?.seatSelection?.role).toBe('fix');
    expect(attempt?.seatSelection?.seatId).toBe('fx-1');
    expect(h.state.checkoutCalls).toEqual([
      {
        clonePath: CLONE_PATH,
        worktreePath: WORKTREE_PATH,
        branch: FROM_BRANCH,
        expectedHead: FROM_HEAD,
        recordedHost: {
          kind: 'opencode',
          hostName: HOST_NAME,
          host: null,
          remotePort: 4001,
          agent: null,
          model: null,
          variant: null,
        },
      },
    ]);
    expect(h.state.prepareCalls[0]?.seatRole).toBe('fix');
    expect(h.state.prepareCalls[0]?.proseMarkdown).toContain('Continue from the failing gate.');
    expect(h.state.prepareCalls[0]?.baseCommit).toBe(MAIN_TIP);
    const activeKey = resumeKey(0);
    const entries = await h.entriesForKey(activeKey);
    expect(entries.map((entry) => [entry.kind, entry.outcome, entry.reasonCode, entry.mintedId])).toEqual([
      ['intent', null, null, 'req:' + digestsFor(requestFixture()).requestDigest],
      ['result', 'completed', 'started', null],
    ]);
    expect(await h.openKeys()).toEqual([]);
  });

  it('omits resumedFromRunId for a non-run conductor branch', async () => {
    const h = await harness({ runs: [stoppedRunFixture()] });
    const result = await h.start({
      resume: { fromBranch: RESCUE_BRANCH, fromHead: FROM_HEAD, handover: { status: 'read', markdown: PLAIN_HANDOVER } },
    });
    expect(result.outcome).toBe('started');
    const created = h.state.runs.find((run) => run.runId === RUN_ID);
    expect(created?.branchName).toBe(RESCUE_BRANCH);
    expect(Object.hasOwn(created ?? {}, 'resumedFromRunId')).toBe(false);
    expect(h.state.checkoutCalls[0]?.branch).toBe(RESCUE_BRANCH);
  });

  it('recovers across every crash point between start-resume intent and result without registering twice', async () => {
    const crashPoints: readonly (keyof Pick<
      HarnessState,
      'checkoutResult' | 'failBrief' | 'failAttemptSave' | 'failRunCreate' | 'failClosingAppend'
    >)[] = ['checkoutResult', 'failBrief', 'failAttemptSave', 'failRunCreate', 'failClosingAppend'];
    for (const crash of crashPoints) {
      const h = await harness({ runs: [stoppedRunFixture()] });
      const fault: Partial<HarnessState> = { [crash]: true };
      if (crash === 'checkoutResult') {
        fault.checkoutResult = 'throw';
      }
      if (crash === 'failClosingAppend') {
        fault.failClosingAppend = true;
      }
      Object.assign(h.state, fault);
      const crashed = await h.start();
      expect(crashed.outcome, crash).toBe('incomplete');
      expect(await h.openKeys(), crash).toEqual([resumeKey(0)]);
      Object.assign(h.state, {
        checkoutResult: undefined,
        failBrief: false,
        failAttemptSave: false,
        failRunCreate: false,
        failClosingAppend: false,
      });
      const recovered = await h.start();
      expect(recovered, crash).toEqual({
        outcome: 'started',
        runId: RUN_ID,
        attemptId: ATTEMPT_ID,
        hostName: HOST_NAME,
        worktreePath: WORKTREE_PATH,
      });
      const entries = await h.entriesForKey(resumeKey(0));
      expect(entries.filter((entry) => entry.kind === 'intent'), crash).toHaveLength(1);
      expect(entries.filter((entry) => entry.outcome === 'completed'), crash).toHaveLength(1);
      expect(h.state.runs.filter((run) => run.runId === RUN_ID), crash).toHaveLength(1);
      expect(h.state.attempts.size, crash).toBe(1);
      expect(h.state.reserveCalls, crash).toHaveLength(1);
      expect(await h.openKeys(), crash).toEqual([]);
    }
  });

  it('returns incomplete journal-unknown on a same-open retry when admission or capacity throws', async () => {
    const key = resumeKey(0);
    const digest = digestsFor(requestFixture());
    const seeded = async () =>
      await harness({
        runs: [stoppedRunFixture()],
        runEntries: [
          intentEntry(SEED_ID_PREFIX + '1', key, RUN_ID, 'req:' + digest.requestDigest, {
            recordedAtIso: NOW,
          }),
        ],
      });

    const repositoryFailure = await seeded();
    repositoryFailure.state.failWorkOrderRead = true;
    expect(await repositoryFailure.start()).toEqual({
      outcome: 'incomplete',
      runId: RUN_ID,
      attemptId: ATTEMPT_ID,
      step: 'reserve',
      reason: 'journal-unknown',
    });
    expect(await repositoryFailure.openKeys()).toEqual([key]);

    const capacityFailure = await seeded();
    capacityFailure.state.reserveResult = 'throw';
    expect(await capacityFailure.start()).toEqual({
      outcome: 'incomplete',
      runId: RUN_ID,
      attemptId: ATTEMPT_ID,
      step: 'reserve',
      reason: 'journal-unknown',
    });
    expect(await capacityFailure.openKeys()).toEqual([key]);
    capacityFailure.state.reserveResult = undefined;
    expect((await capacityFailure.start()).outcome).toBe('started');
    expect((await capacityFailure.entriesForKey(key)).filter((entry) => entry.kind === 'intent')).toHaveLength(1);
    expect(await capacityFailure.openKeys()).toEqual([]);
  });

  it('refuses idempotency-conflict on changed payload or same-completed without matching run', async () => {
    const request = requestFixture();
    const digest = digestsFor(request);
    const key = resumeKey(0);
    const h = await harness({
      runs: [stoppedRunFixture()],
      runEntries: [
        intentEntry(SEED_ID_PREFIX + '1', key, RUN_ID, 'req:' + digest.requestDigest, {
          recordedAtIso: NOW,
        }),
        resultEntry(SEED_ID_PREFIX + '2', key, RUN_ID, 'completed', 'started', {
          recordedAtIso: LATER,
        }),
      ],
    });
    const before = h.state.appended.length;
    // `same-completed` with no run listing the attempt first never continues.
    expect(await h.start()).toEqual({ outcome: 'refused', reason: 'idempotency-conflict' });
    // Every changed field of the same resumed request is a conflict before any write.
    for (const overrides of [
      { attemptId: 'attempt-other-1' },
      { runId: OTHER_RUN_ID },
      { nowIso: LATER },
      { resume: { ...request.resume, handover: { status: 'read', markdown: '# Different handover\n' } } },
      { brief: briefFixture({ proseMarkdown: '# Different\n\nChanged prose.\n' }) },
    ]) {
      expect(await h.start(overrides), JSON.stringify(Object.keys(overrides))).toEqual({
        outcome: 'refused',
        reason: 'idempotency-conflict',
      });
    }
    expect(h.state.appended.length).toBe(before);
    expect(h.state.reserveCalls).toHaveLength(0);

    // `same-completed` with the matching run listing the attempt first is `started`,
    // and appends the final result once when the intent was still open.
    const withRun = await harness({
      runs: [stoppedRunFixture(), newRunFixture()],
      attempts: [attemptFixture()],
      runEntries: [
        intentEntry(SEED_ID_PREFIX + '1', key, RUN_ID, 'req:' + digest.requestDigest, {
          recordedAtIso: NOW,
        }),
      ],
    });
    expect(await withRun.start()).toEqual({
      outcome: 'started',
      runId: RUN_ID,
      attemptId: ATTEMPT_ID,
      hostName: HOST_NAME,
      worktreePath: WORKTREE_PATH,
    });
    expect(await withRun.entriesForKey(key)).toHaveLength(2);
    expect(await withRun.openKeys()).toEqual([]);
  });

  it('refuses the second of two starts whose intent append answers duplicate-key and releases its reservation', async () => {
    const h = await harness({ runs: [stoppedRunFixture()] });
    h.state.raceIntentDuringReserve = true;
    const refused = await h.start();
    expect(refused).toEqual({ outcome: 'refused', reason: 'idempotency-conflict' });
    expect(h.state.released).toEqual([ATTEMPT_ID]);
    expect(h.state.reserveCalls).toHaveLength(1);
    const entries = await h.entriesForKey(resumeKey(0));
    expect(entries.filter((entry) => entry.kind === 'intent')).toHaveLength(1);
    // The retry sees the open intent of the exact request and completes it once.
    expect(await h.start()).toEqual({
      outcome: 'started',
      runId: RUN_ID,
      attemptId: ATTEMPT_ID,
      hostName: HOST_NAME,
      worktreePath: WORKTREE_PATH,
    });
    expect((await h.entriesForKey(resumeKey(0))).filter((entry) => entry.kind === 'intent')).toHaveLength(1);
    expect(await h.openKeys()).toEqual([]);
  });

  it('names the run whose open intent blocks a resume and starts exactly once after that run is abandoned again', async () => {
    const key = resumeKey(0);
    const otherDigest = digestsFor({
      ...requestFixture(),
      attemptId: OTHER_ATTEMPT_ID,
      runId: OTHER_RUN_ID,
    });
    const h = await harness({
      runs: [stoppedRunFixture()],
      runEntries: [
        intentEntry(SEED_ID_PREFIX + '1', key, OTHER_RUN_ID, 'req:' + otherDigest.requestDigest, {
          recordedAtIso: NOW,
        }),
      ],
    });
    const detail = `start-resume intent open for ${OTHER_RUN_ID}; abandon that run again to close it`;
    expect(await h.start()).toEqual({ outcome: 'refused', reason: 'idempotency-conflict', detail });
    expect(h.state.reserveCalls).toHaveLength(0);
    const abandoned = await h.useCase.abandonStart({
      runId: OTHER_RUN_ID,
      attemptId: OTHER_ATTEMPT_ID,
      nowIso: LATER,
    });
    expect(abandoned.outcome).toBe('abandoned');
    expect(await h.openKeys()).toEqual([]);
    expect(await h.start()).toEqual({
      outcome: 'started',
      runId: RUN_ID,
      attemptId: ATTEMPT_ID,
      hostName: HOST_NAME,
      worktreePath: WORKTREE_PATH,
    });
    expect((await h.entriesForKey(key)).filter((entry) => entry.kind === 'intent')).toHaveLength(1);
    expect(await h.openKeys()).toEqual([]);
  });

  it('refuses non-conductor branches and branches held by live runs', async () => {
    const h = await harness({
      runs: [
        stoppedRunFixture(),
        newRunFixture({ runId: OTHER_RUN_ID, workOrderId: 'wo-other-1', branchName: FROM_BRANCH }),
      ],
    });
    const before = h.state.appended.length;
    expect(
      await h.start({
        resume: {
          fromBranch: 'feature/not-conductor',
          fromHead: FROM_HEAD,
          handover: { status: 'read', markdown: PLAIN_HANDOVER },
        },
      }),
    ).toEqual({ outcome: 'refused', reason: 'branch-not-conductor' });
    expect(await h.start()).toEqual({ outcome: 'refused', reason: 'branch-held' });
    expect(h.state.reserveCalls).toHaveLength(0);
    expect(h.state.appended.length).toBe(before);
  });

  it('releases slot and closes intent on head-mismatch or worktree-dirty and returns journal-unknown if closing append throws', async () => {
    for (const reason of ['head-mismatch', 'worktree-dirty'] as const) {
      const clean = await harness({ runs: [stoppedRunFixture()] });
      clean.state.checkoutResult = { outcome: 'refused', reason };
      expect(await clean.start(), reason).toEqual({ outcome: 'refused', reason });
      expect(clean.state.released, reason).toEqual([ATTEMPT_ID]);
      expect(await clean.openKeys(), reason).toEqual([]);
      const closed = await clean.entriesForKey(resumeKey(0));
      expect(closed.at(-1)?.outcome, reason).toBe('refused');
      expect(closed.at(-1)?.reasonCode, reason).toBe(reason);

      const throwing = await harness({ runs: [stoppedRunFixture()] });
      throwing.state.checkoutResult = { outcome: 'refused', reason };
      throwing.state.failClosingAppend = true;
      expect(await throwing.start(), reason).toEqual({
        outcome: 'incomplete',
        runId: RUN_ID,
        attemptId: ATTEMPT_ID,
        step: 'worktree',
        reason: 'journal-unknown',
      });
      expect(throwing.state.released, reason).toEqual([ATTEMPT_ID]);
      expect(await throwing.openKeys(), reason).toEqual([resumeKey(0)]);
    }
  });

  it('returns incomplete journal-unknown or worktree-unknown when journal or checkout fails', async () => {
    const unreadable = await harness({ runs: [stoppedRunFixture()] });
    unreadable.state.journalReadFails = 'forRun';
    expect(await unreadable.start()).toEqual({
      outcome: 'incomplete', runId: RUN_ID, attemptId: ATTEMPT_ID, step: 'reserve', reason: 'journal-unknown',
    });
    expect(unreadable.state.reserveCalls).toHaveLength(0);

    const unreadableKey = await harness({ runs: [stoppedRunFixture()] });
    const beforeKeyRead = unreadableKey.state.appended.length;
    unreadableKey.state.journalReadFails = 'forKey';
    expect(await unreadableKey.start()).toEqual({
      outcome: 'incomplete', runId: RUN_ID, attemptId: ATTEMPT_ID, step: 'reserve', reason: 'journal-unknown',
    });
    expect(unreadableKey.state.appended).toHaveLength(beforeKeyRead);

    const unwired = await harness({ runs: [stoppedRunFixture()], withoutJournalAppend: true });
    expect(await unwired.start()).toEqual({
      outcome: 'incomplete', runId: RUN_ID, attemptId: ATTEMPT_ID, step: 'reserve', reason: 'journal-unknown',
    });
    expect(unwired.state.reserveCalls).toHaveLength(0);

    const noCapacity = await harness({ runs: [stoppedRunFixture()] });
    const beforeReserve = noCapacity.state.appended.length;
    noCapacity.state.reserveResult = { outcome: 'no-capacity' };
    expect(await noCapacity.start()).toEqual({ outcome: 'no-capacity' });
    expect(noCapacity.state.appended).toHaveLength(beforeReserve);
    noCapacity.state.reserveResult = undefined;
    expect((await noCapacity.start()).outcome).toBe('started');
    expect((await noCapacity.entriesForKey(resumeKey(0))).filter((entry) => entry.kind === 'intent')).toHaveLength(1);

    for (const checkout of ['absent', 'throw', { outcome: 'unknown' }] as const) {
      const failing = await harness({ runs: [stoppedRunFixture()] });
      failing.state.checkoutResult = checkout as HarnessState['checkoutResult'];
      expect(await failing.start(), JSON.stringify(checkout)).toEqual({
        outcome: 'incomplete', runId: RUN_ID, attemptId: ATTEMPT_ID, step: 'worktree', reason: 'worktree-unknown',
      });
      expect(await failing.openKeys(), JSON.stringify(checkout)).toEqual([resumeKey(0)]);
    }

    const throwing = await harness({ runs: [stoppedRunFixture()] });
    const beforeThrow = throwing.state.appended.length;
    throwing.state.journalAppendFails = true;
    expect(await throwing.start()).toEqual({
      outcome: 'incomplete', runId: RUN_ID, attemptId: ATTEMPT_ID, step: 'reserve', reason: 'journal-unknown',
    });
    expect(throwing.state.appended).toHaveLength(beforeThrow);
  });
});
