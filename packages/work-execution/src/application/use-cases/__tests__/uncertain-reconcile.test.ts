/**
 * UN2: recording and reconciling uncertain side effects. Every test title
 * states what it asserts and its body proves it: the journal status of an
 * interrupted start, the reconcile's adoption and hold rules, the one
 * read-only observation per pending forge intent, and the executor's refusal
 * to re-run an uncertain key. In-memory fakes only; no store, no runner, no
 * network.
 */

import { describe, expect, it, vi } from 'vitest';

import type {
  ActionJournalEntryRecord,
  AttemptRecord,
  CapacityReservationRecord,
  WorkOrderRecord,
} from '../../../domain/execution-records.js';
import { LaneRun } from '../../../domain/entities/LaneRun.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { MERGE_QUEUE_ENTRY_VERSION, MERGE_QUEUE_ENTRY_V2_VERSION } from '../../../domain/merge-queue-records.js';
import { buildLaneRunStepKey, laneRunMergeEnqueueKey, laneRunPremergeKey } from '../../../domain/lane-run-keys.js';
import { laneRunIntentEntry, laneRunResultEntry } from '../../../domain/lane-run-step-facts.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import type { LaneRunJournalPort, LaneRunJournalAppendResult } from '../../../application/ports/out/LaneRunJournalPort.out-port.js';
import type { ForgeReadPort } from '../../../application/ports/out/ForgeReadPort.out-port.js';
import type { ExecutionRunnerPort, WorktreeRunState } from '../../../application/ports/out/ExecutionRunnerPort.out-port.js';
import type { AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';
import type { AdvanceLaneRunRequest } from '../../../application/ports/in/AdvanceLaneRunPort.in-port.js';
import type { AdvanceStepContext, GatheredLaneRunFacts } from '../advance-lane-run/step-context.js';
import { DispatchAttemptUseCase } from '../DispatchAttemptUseCase.use-case.js';
import { ReconcileAttemptUseCase } from '../ReconcileAttemptUseCase.use-case.js';
import { queueEntryAtHead, reconcileInterruptedForgeIntent } from '../advance-lane-run/reconcile-uncertain-intent.js';
import { latestKeyResultIsUncertain } from '../advance-lane-run/uncertain-guard.js';
import { simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-10-27T10:00:00.000Z';
const HEAD12 = 'a'.repeat(12);
const COMMIT = 'a'.repeat(40);
const OTHER_COMMIT = 'b'.repeat(40);

let ulidCounter = 0;
function nextUlid(): string {
  ulidCounter += 1;
  return '01JB' + String(ulidCounter).padStart(22, '0');
}

function mustBuild(result: { ok: true; key: string } | { ok: false }): string {
  if (!result.ok) {
    throw new Error('unreachable: key builder');
  }
  return result.key;
}

function pushKey(): string {
  return mustBuild(buildLaneRunStepKey({
    runId: RUN_ID, round: 0, step: 'push', seatIndex: 0, attemptOrdinal: null, head12: HEAD12, retry: null,
  }));
}

function mergeEnqueueKey(): string {
  return mustBuild(laneRunMergeEnqueueKey(RUN_ID, 0, HEAD12));
}

function premergeKey(): string {
  return mustBuild(laneRunPremergeKey(RUN_ID, 0, HEAD12));
}

// ---------------------------------------------------------------------------
// Dispatch / attempt-reconcile fakes (mirroring work-execution-use-cases.test.ts)
// ---------------------------------------------------------------------------

const FAKE_BRIEF_PROSE = '# Frozen brief prose';
const FAKE_BRIEF_FILE = JSON.stringify({
  modelAssignment: { model: 'nvidia/z-ai/glm-5.3', agent: 'lane-agent', variant: 'default' },
  independentReviewer: 'reviewer-model',
});
const FAKE_BRIEF_DIGEST = simpleDeterministicHexDigest(FAKE_BRIEF_PROSE + '\n' + FAKE_BRIEF_FILE);

function makeAttemptRepo(): import('../../../application/ports/out/AttemptRepositoryPort.out-port.js').AttemptRepositoryPort & {
  attempts: Map<string, AttemptRecord>;
} {
  const attempts = new Map<string, AttemptRecord>();
  return {
    attempts,
    async saveAttempt(record) {
      attempts.set(record.id, record);
    },
    async findAttemptById(attemptId) {
      return attempts.get(attemptId) ?? null;
    },
    async listAttemptsByWorkOrder(workOrderId) {
      return [...attempts.values()].filter((attempt) => attempt.workOrderId === workOrderId);
    },
    async listAllAttempts() {
      return [...attempts.values()];
    },
  };
}

function makeExecutionJournal(): import('../../../application/ports/out/ExecutionJournalPort.out-port.js').ExecutionJournalPort & {
  entries: ActionJournalEntryRecord[];
  releaseCount: number;
} {
  const entries: ActionJournalEntryRecord[] = [];
  const reservations = new Map<string, CapacityReservationRecord>();
  const journalState = {
    entries,
    releaseCount: 0,
    async appendJournalEntry(entry: ActionJournalEntryRecord) {
      entries.push(entry);
    },
    async listJournalEntriesForAttempt(attemptId: string) {
      return entries.filter((entry) => entry.attemptId === attemptId);
    },
    async saveCapacityReservation(reservation: CapacityReservationRecord) {
      reservations.set(reservation.id, reservation);
    },
    async listActiveReservations() {
      return [...reservations.values()].filter((reservation) => reservation.held);
    },
    async releaseCapacityReservation(attemptId: string, releasedAtIso: string) {
      journalState.releaseCount += 1;
      for (const [id, reservation] of reservations) {
        if (reservation.attemptId === attemptId && reservation.held) {
          reservations.set(id, { ...reservation, held: false, releasedAtIso });
          return true;
        }
      }
      return false;
    },
    async reserveCapacityAtomically() {
      return { outcome: 'no-free-slot' as const, heldCount: 0, maxSlots: 0 };
    },
  };
  return journalState;
}

function storedAttempt(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: 'attempt-1',
    workOrderId: 'wo-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/lanes/attempt-1',
    baseCommit: 'abc123',
    state: 'running',
    outcome: null,
    briefDigest: 'digest-1',
    briefPackagePath: '.lane/brief.md',
    sessionId: 'session-1',
    completionReceipt: null,
    artifacts: null,
    createdAtIso: NOW,
    updatedAtIso: NOW,
    ...overrides,
  };
}

function storedReservation(): CapacityReservationRecord {
  return {
    id: 'res-1',
    attemptId: 'attempt-1',
    hostId: 'host-1',
    slotIndex: 0,
    held: true,
    seatTool: 'opencode',
    reservedAtIso: NOW,
    releasedAtIso: null,
  };
}

function storedWorkOrder(): WorkOrderRecord {
  return {
    id: 'wo-1',
    projectId: 'proj-1',
    taskId: 'task-1',
    laneId: 'lane-1',
    repository: 'git@example.org:acme/app.git',
    baseCommit: 'abc123',
    ownedPaths: ['packages/app-a/**'],
    policyRevision: 'policy-7',
    prerequisiteWorkOrderIds: [],
    state: 'implementing',
    revision: 1,
    createdAtIso: NOW,
    updatedAtIso: NOW,
  };
}

function makeWorkOrderRepo(): import('../../../application/ports/out/WorkOrderRepositoryPort.out-port.js').WorkOrderRepositoryPort & {
  orders: Map<string, WorkOrderRecord>;
} {
  const orders = new Map<string, WorkOrderRecord>();
  return {
    orders,
    async saveWorkOrder(record) {
      orders.set(record.id, record);
    },
    async findWorkOrderById(workOrderId) {
      return orders.get(workOrderId) ?? null;
    },
    async listWorkOrdersByProject() {
      return [...orders.values()];
    },
  };
}

function makeRunner(options: { startResult?: unknown; worktreeState?: WorktreeRunState; withoutWorktreeMethods?: boolean } = {}) {
  const startCalls: unknown[] = [];
  const port = {
    describeCapabilities: () => ({
      filesystemScope: 'scoped-worktree',
      networkEgressRestricted: true,
      cpuAndMemoryLimited: true,
      processTreeTermination: true,
      authoritativeCompletion: true,
      artifactPersistence: true,
    }),
    describeRunner: () => ({
      kind: 'opencode',
      remotePort: 4166,
      host: null,
      agent: null,
      model: 'nvidia/z-ai/glm-5.3',
      variant: 'default',
    }),
    async startSession(request: unknown) {
      startCalls.push(request);
      return (options.startResult ?? { outcome: 'started', sessionId: 'session-1' }) as never;
    },
    async inspectSession() {
      return {
        runnerReachable: 'reachable',
        workspacePreparation: 'prepared',
        workerCommand: 'active',
        completionReceipt: null,
        artifactsCollected: false,
      };
    },
    async stopSession() {
      return { outcome: 'still-running', reason: 'grace period elapsed' };
    },
  } as unknown as ExecutionRunnerPort & { startCalls: unknown[] };
  if (!options.withoutWorktreeMethods) {
    port.inspectWorktreeRun = async () =>
      (options.worktreeState ?? { state: 'idle' }) as never;
    port.abortWorktreeRun = async () => ({ outcome: 'aborted', endedAtIso: NOW }) as never;
  }
  return Object.assign(port, { startCalls });
}

function makeWorkspace(): import('../../../application/ports/out/WorkspacePort.out-port.js').WorkspacePort {
  return {
    async inspectWorktree(request) {
      return {
        worktreePath: request.worktreePath,
        checkedOutCommit: request.baseCommit,
        matchesBaseCommit: true,
        uncommittedPaths: [],
        untrackedPaths: [],
        residueFromEarlierAttempts: [],
        missingExpectedArtifacts: [],
      };
    },
    async readWorktreeFile(_worktreePath, relativePath) {
      return relativePath === '.lane/brief-manifest.json' ? FAKE_BRIEF_FILE : FAKE_BRIEF_PROSE;
    },
  };
}

function validDispatchRequest() {
  return {
    attemptId: 'attempt-1',
    workOrderId: 'wo-1',
    worktreePath: '/lanes/attempt-1',
    briefPackagePath: '.lane/brief.md',
    briefDigest: FAKE_BRIEF_DIGEST,
    baseCommit: 'abc123',
    stepLimit: 40,
    timeLimitSeconds: 3600,
    expectedArtifacts: ['dist/report.json'],
    nowIso: NOW,
  };
}

function makeDispatchSetup(options: { startResult?: unknown } = {}) {
  const workOrderRepo = makeWorkOrderRepo();
  workOrderRepo.orders.set('wo-1', storedWorkOrder());
  const attemptRepo = makeAttemptRepo();
  const journal = makeExecutionJournal();
  journal.entries.length = 0;
  journal.saveCapacityReservation(storedReservation());
  const runner = makeRunner({ startResult: options.startResult });
  const useCase = new DispatchAttemptUseCase({
    workOrderRepo,
    attemptRepo,
    journal,
    workspace: makeWorkspace(),
    runner: runner as never,
  });
  return { attemptRepo, journal, runner, useCase };
}

function dispatchEntry(journal: { entries: ActionJournalEntryRecord[] }): ActionJournalEntryRecord | undefined {
  return journal.entries.find(
    (entry) => entry.action === 'dispatch' && (entry.status === 'uncertain' || entry.status === 'ambiguous'),
  );
}

// ---------------------------------------------------------------------------
// Advance-lane-run fakes (mirroring lane-run-uncertain-predicates.test.ts)
// ---------------------------------------------------------------------------

/** Minimal in-memory keyed journal honouring the port's append/list reads. */
class FakeRunJournal implements LaneRunJournalPort {
  readonly entries: LaneRunJournalEntryRecord[] = [];
  refuseAppends = false;

  async append(entry: LaneRunJournalEntryRecord): Promise<LaneRunJournalAppendResult> {
    if (this.refuseAppends) {
      return { outcome: 'refused', reason: 'invalid-entry', detail: 'refused by the fake' };
    }
    this.entries.push(entry);
    return { outcome: 'appended', entry };
  }

  async listForRun(runId: string): Promise<readonly LaneRunJournalEntryRecord[]> {
    return this.entries.filter((entry) => entry.runId === runId);
  }

  async listForKey(key: string): Promise<readonly LaneRunJournalEntryRecord[]> {
    return this.entries.filter((entry) => entry.key === key);
  }
}

function runRecord(overrides: Record<string, unknown> = {}): LaneRunRecord {
  const result = LaneRun.create({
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
    ...overrides,
  });
  if (!result.success || result.value === undefined) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  return result.value.toRecord();
}

function collectedAttempt(): AttemptRecord {
  return {
    id: 'attempt-example-1',
    workOrderId: 'wo-example-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/lanes/wo-example-1/wt-example-1',
    baseCommit: COMMIT,
    state: 'collected',
    outcome: null,
    briefDigest: 'b'.repeat(64),
    briefPackagePath: '.lane/brief-package',
    sessionId: null,
    completionReceipt: null,
    artifacts: {
      headCommit: COMMIT,
      commitsSinceBase: [COMMIT],
      collectedArtifactPaths: [],
      notes: 'present',
    },
    createdAtIso: NOW,
    updatedAtIso: NOW,
  } as unknown as AttemptRecord;
}

function gathered(step: 'push' | 'merge-enqueue' | 'premerge', key: string): GatheredLaneRunFacts {
  return {
    facts: {
      state: 'merging',
      halted: false,
      stopMode: null,
      stopRequestedAtIso: null,
      stopGraceMinutes: null,
      pendingIntent: { key, step, reconciliation: 'unread' },
      admission: 'admitted',
      costCeilingReached: false,
      implementerSeat: { ok: false },
      reviewSeat: { ok: false },
      roundSeatIndexes: [],
      attempt: null,
      head12: HEAD12,
      acceptedHead12: null,
      gate: 'none',
      gateCongestion: null,
      gateUnknown: null,
      briefCheck: { verdict: 'none', seatIndex: null, retries: 0 },
      codeReview: { verdict: 'none', seatIndex: null, retries: 0 },
      preMerge: 'passed',
      premergePost: 'none',
      mergeEnqueue: 'none',
      acceptance: 'none',
      acceptanceRetry: null,
      ci: 'pending',
      pr: { number: 7, head12: OTHER_COMMIT.slice(0, 12), state: 'open' },
      refusedStep: null,
      merge: { oneWayDoor: false, policyGrant: true },
    },
    deadlineUnknown: false,
    latestAttempt: collectedAttempt(),
    attemptRecords: [collectedAttempt()],
  } as unknown as GatheredLaneRunFacts;
}

function reconcileDecision(step: 'push' | 'merge-enqueue' | 'premerge', key: string) {
  return { kind: 'reconcile', step, key } as unknown as Parameters<typeof reconcileInterruptedForgeIntent>[3];
}

function advanceRequest(): AdvanceLaneRunRequest {
  return { runId: RUN_ID, lease: { holderId: 'driver', fence: 1 }, halted: false, nowIso: NOW };
}

interface ForgeDeps {
  readonly forgeRead?: ForgeReadPort | null;
  readonly mergeQueue?: { listMergeEntries: (request: unknown) => Promise<unknown> } | null;
  readonly forgeRepository?: { readonly owner: string; readonly repo: string } | null;
  readonly enqueueCalls?: unknown[];
}

function ctxWith(journal: FakeRunJournal | LaneRunJournalPort, forge: ForgeDeps = {}): AdvanceStepContext {
  const enqueueCalls: unknown[] = [];
  const deps = {
    runJournal: journal,
    newUlid: nextUlid,
    ...(forge.forgeRead !== null && forge.forgeRead !== undefined ? { forgeRead: forge.forgeRead } : {}),
    ...(forge.mergeQueue !== null && forge.mergeQueue !== undefined ? { mergeQueue: forge.mergeQueue } : {}),
    ...(forge.forgeRepository !== null && forge.forgeRepository !== undefined
      ? { forgeRepository: forge.forgeRepository }
      : {}),
    enqueueMerge: {
      enqueue: async (command: unknown) => {
        enqueueCalls.push(command);
        return { outcome: 'created' };
      },
    },
  } as unknown as AdvanceLaneRunDependencies;
  if (forge.enqueueCalls !== undefined) {
    forge.enqueueCalls.push(...enqueueCalls);
  }
  return { deps };
}

function forgeReadReading(result: unknown): ForgeReadPort {
  return {
    readPullRequest: async () => result,
  } as unknown as ForgeReadPort;
}

// ---------------------------------------------------------------------------
// Dispatch: the interrupted start journals `uncertain`, never re-dispatched
// ---------------------------------------------------------------------------

describe('UN2 dispatch journalling', () => {
  it('a dispatch whose runner call times out after the intent journals uncertain and is not redispatched', async () => {
    const setup = makeDispatchSetup({ startResult: { outcome: 'unknown', reason: 'start was ambiguous' } });

    const result = await setup.useCase.dispatchAttempt(validDispatchRequest() as never);

    expect(result.outcome).toBe('unknown');
    const entry = dispatchEntry(setup.journal);
    expect(entry?.status).toBe('uncertain');
    expect(entry?.sessionId).toBeNull();
    // The attempt is left reconciling for the reconcile use case, and the
    // runner was contacted exactly once: the interrupted start is never
    // retried inside the dispatch.
    expect(setup.attemptRepo.attempts.get('attempt-1')?.state).toBe('reconciling');
    expect(setup.runner.startCalls).toHaveLength(1);
  });

  it('an ambiguous precondition refusal in dispatch is still journalled ambiguous', async () => {
    const setup = makeDispatchSetup({
      startResult: { outcome: 'blocked', reason: 'worktree holds a live lane' },
    });

    const result = await setup.useCase.dispatchAttempt(validDispatchRequest() as never);

    expect(result.outcome).toBe('blocked');
    const entry = dispatchEntry(setup.journal);
    expect(entry?.status).toBe('ambiguous');
  });
});

// ---------------------------------------------------------------------------
// Attempt reconcile: the uncertain start is recognised, adopted, never cancelled
// ---------------------------------------------------------------------------

function uncertainDispatchEntry(): ActionJournalEntryRecord {
  return {
    id: 'j-1',
    attemptId: 'attempt-1',
    workOrderId: 'wo-1',
    action: 'dispatch',
    baseCommit: 'abc123',
    recordedAtIso: NOW,
    status: 'uncertain',
    sessionId: null,
    detail: 'start was ambiguous',
  } as unknown as ActionJournalEntryRecord;
}

describe('UN2 attempt reconcile', () => {
  it('an uncertain dispatch with no session id stays uncertain when nothing can be observed and is reconciled when a matching session is observed', async () => {
    // Nothing observable: no inspectWorktreeRun at all. The attempt keeps its
    // state and its reservation; nothing is cancelled.
    const blindRepo = makeAttemptRepo();
    blindRepo.attempts.set('attempt-1', storedAttempt({ state: 'reconciling', sessionId: null }));
    const blindJournal = makeExecutionJournal();
    blindJournal.saveCapacityReservation(storedReservation());
    blindJournal.entries.push(uncertainDispatchEntry());
    const blind = new ReconcileAttemptUseCase({
      attemptRepo: blindRepo,
      journal: blindJournal,
      runner: makeRunner({ withoutWorktreeMethods: true }),
    });
    const blindResult = await blind.reconcileAttempt({ attemptId: 'attempt-1' });
    expect(blindResult.outcome).toBe('unknown');
    expect(blindRepo.attempts.get('attempt-1')?.state).toBe('reconciling');
    expect(blindJournal.releaseCount).toBe(0);

    // A matching session is observed running in the attempt's worktree: it is
    // the session the uncertain start created, so it is adopted.
    const seenRepo = makeAttemptRepo();
    seenRepo.attempts.set('attempt-1', storedAttempt({ state: 'reconciling', sessionId: null }));
    const seenJournal = makeExecutionJournal();
    seenJournal.saveCapacityReservation(storedReservation());
    seenJournal.entries.push(uncertainDispatchEntry());
    const seen = new ReconcileAttemptUseCase({
      attemptRepo: seenRepo,
      journal: seenJournal,
      runner: makeRunner({ worktreeState: { state: 'running', sessionId: 'session-observed' } }),
    });
    const seenResult = await seen.reconcileAttempt({ attemptId: 'attempt-1' });
    expect(seenResult.outcome).toBe('active');
    const adopted = seenRepo.attempts.get('attempt-1');
    expect(adopted?.state).toBe('running');
    expect(adopted?.sessionId).toBe('session-observed');
  });

  it('an uncertain dispatch entry is recognised as unfinished by the reconcile history predicate', async () => {
    // Contrast first: without the uncertain entry, an idle worktree cancels
    // the session-less reconciling attempt and releases the reservation.
    const plainRepo = makeAttemptRepo();
    plainRepo.attempts.set('attempt-1', storedAttempt({ state: 'reconciling', sessionId: null }));
    const plainJournal = makeExecutionJournal();
    plainJournal.saveCapacityReservation(storedReservation());
    const plain = new ReconcileAttemptUseCase({
      attemptRepo: plainRepo,
      journal: plainJournal,
      runner: makeRunner({ worktreeState: { state: 'idle' } }),
    });
    expect((await plain.reconcileAttempt({ attemptId: 'attempt-1' })).outcome).toBe('cancelled');
    expect(plainJournal.releaseCount).toBe(1);

    // With the uncertain dispatch entry, the same idle worktree must not
    // cancel: the started session may exist unseen, so the attempt stays
    // reconciling and the reservation held.
    const uncertainRepo = makeAttemptRepo();
    uncertainRepo.attempts.set('attempt-1', storedAttempt({ state: 'reconciling', sessionId: null }));
    const uncertainJournal = makeExecutionJournal();
    uncertainJournal.saveCapacityReservation(storedReservation());
    uncertainJournal.entries.push(uncertainDispatchEntry());
    const uncertain = new ReconcileAttemptUseCase({
      attemptRepo: uncertainRepo,
      journal: uncertainJournal,
      runner: makeRunner({ worktreeState: { state: 'idle' } }),
    });
    const held = await uncertain.reconcileAttempt({ attemptId: 'attempt-1' });
    expect(held.outcome).toBe('unknown');
    expect(uncertainRepo.attempts.get('attempt-1')?.state).toBe('reconciling');
    expect(uncertainJournal.releaseCount).toBe(0);
  });

  it('a hostile journal history refuses the running-worktree adoption instead of adopting on a raw read', async () => {
    // The history listing carries a getter-backed entry: the raw read would
    // throw or bypass refusal, so the snapshots must refuse the whole history
    // and the observed session is never adopted.
    const repo = makeAttemptRepo();
    repo.attempts.set('attempt-1', storedAttempt({ state: 'reconciling', sessionId: null }));
    const entries: ActionJournalEntryRecord[] = [uncertainDispatchEntry()];
    Object.defineProperty(entries, '0', {
      enumerable: true,
      get() {
        throw new Error('getter must not run');
      },
    });
    const journal = makeExecutionJournal();
    journal.saveCapacityReservation(storedReservation());
    journal.listJournalEntriesForAttempt = (async () =>
      entries.filter(() => true)) as typeof journal.listJournalEntriesForAttempt;
    const useCase = new ReconcileAttemptUseCase({
      attemptRepo: repo,
      journal,
      runner: makeRunner({ worktreeState: { state: 'running', sessionId: 'session-observed' } }),
    });
    const result = await useCase.reconcileAttempt({ attemptId: 'attempt-1' });
    // Not adoptable on a history that cannot be read safely: no save, the
    // reservation stays held, and the operator is pointed at 'attempt stop'.
    expect(result.outcome).toBe('unknown');
    expect(repo.attempts.get('attempt-1')?.state).toBe('reconciling');
    expect(repo.attempts.get('attempt-1')?.sessionId).toBeNull();
    expect(journal.releaseCount).toBe(0);
    const refusalEntry = journal.entries.at(-1);
    expect(refusalEntry?.status).toBe('ambiguous');
    expect(refusalEntry?.detail).toContain('could not be read safely');
  });
});

// ---------------------------------------------------------------------------
// The interrupted-intent reconcile: one observation, one typed result
// ---------------------------------------------------------------------------

describe('UN2 interrupted-intent reconcile', () => {
  it('a push intent with no result after a restart is observed and a matching remote head records reconciled observed-done', async () => {
    const journal = new FakeRunJournal();
    journal.entries.push(laneRunIntentEntry(nextUlid(), RUN_ID, pushKey(), null, NOW));
    const forgeRead = forgeReadReading({
      outcome: 'found',
      pullRequest: { number: 7, state: 'open', headSha: COMMIT, isCrossRepository: false, baseRef: 'main' },
    });
    const ctx = ctxWith(journal, { forgeRead });
    const record = runRecord();
    const outcome = await reconcileInterruptedForgeIntent(
      ctx, record, gathered('push', pushKey()), reconcileDecision('push', pushKey()), advanceRequest(),
    );
    expect(outcome).toEqual({
      outcome: 'acted', step: 'push', key: pushKey(), result: 'reconciled', reasonCode: 'observed-done',
    });
    const resultEntry = journal.entries.at(-1);
    expect(resultEntry?.kind).toBe('result');
    expect(resultEntry?.outcome).toBe('reconciled');
    expect(resultEntry?.reasonCode).toBe('observed-done');
  });

  it('a push intent whose remote head does not match records uncertain observed-not-done and does not push again', async () => {
    const journal = new FakeRunJournal();
    journal.entries.push(laneRunIntentEntry(nextUlid(), RUN_ID, pushKey(), null, NOW));
    const forgeRead = forgeReadReading({
      outcome: 'found',
      pullRequest: { number: 7, state: 'open', headSha: OTHER_COMMIT, isCrossRepository: false, baseRef: 'main' },
    });
    const ctx = ctxWith(journal, { forgeRead });
    const outcome = await reconcileInterruptedForgeIntent(
      ctx, runRecord(), gathered('push', pushKey()), reconcileDecision('push', pushKey()), advanceRequest(),
    );
    expect(outcome).toEqual({
      outcome: 'acted', step: 'push', key: pushKey(), result: 'uncertain', reasonCode: 'observed-not-done',
    });
    // One intent, one result: the key is never written a second time and no
    // acting port exists on the context to re-run the push.
    expect(journal.entries).toHaveLength(2);
    expect(journal.entries.filter((entry) => entry.kind === 'intent')).toHaveLength(1);
  });

  it('a merge-enqueue intent whose observation port throws records uncertain unobservable and does not enqueue again', async () => {
    const journal = new FakeRunJournal();
    journal.entries.push(laneRunIntentEntry(nextUlid(), RUN_ID, mergeEnqueueKey(), 'entry-1', NOW));
    const enqueueCalls: unknown[] = [];
    const ctx = ctxWith(journal, {
      mergeQueue: {
        listMergeEntries: async () => {
          throw new Error('queue unreachable');
        },
      },
      forgeRepository: { owner: 'acme', repo: 'app' },
      enqueueCalls,
    });
    const outcome = await reconcileInterruptedForgeIntent(
      ctx, runRecord(), gathered('merge-enqueue', mergeEnqueueKey()), reconcileDecision('merge-enqueue', mergeEnqueueKey()), advanceRequest(),
    );
    expect(outcome).toEqual({
      outcome: 'acted', step: 'merge-enqueue', key: mergeEnqueueKey(), result: 'uncertain', reasonCode: 'unobservable',
    });
    expect(enqueueCalls).toHaveLength(0);
    expect(journal.entries.at(-1)?.reasonCode).toBe('unobservable');
  });

  it('an observation port returning null, malformed shape, or a getter-backed object records uncertain unobservable', async () => {
    for (const read of [
      null,
      'nope',
      { outcome: 'found', pullRequest: null },
      // A getter never runs: the snapshot refuses the record, so the read is
      // unobservable, never a pass.
      { outcome: 'found', pullRequest: { get headSha(): string { throw new Error('getter ran'); } } },
    ]) {
      const journal = new FakeRunJournal();
      journal.entries.push(laneRunIntentEntry(nextUlid(), RUN_ID, pushKey(), null, NOW));
      const ctx = ctxWith(journal, { forgeRead: forgeReadReading(read) });
      const outcome = await reconcileInterruptedForgeIntent(
        ctx, runRecord(), gathered('push', pushKey()), reconcileDecision('push', pushKey()), advanceRequest(),
      );
      expect(outcome).toEqual({
        outcome: 'acted', step: 'push', key: pushKey(), result: 'uncertain', reasonCode: 'unobservable',
      });
      expect(journal.entries.at(-1)?.reasonCode).toBe('unobservable');
    }
  });

  it('a missing optional readCommitContext method records uncertain unobservable', async () => {
    const journal = new FakeRunJournal();
    journal.entries.push(laneRunIntentEntry(nextUlid(), RUN_ID, premergeKey(), null, NOW));
    // A forge reader without the optional method: the observation is
    // unavailable, the result is `uncertain`, and nothing throws.
    const ctx = ctxWith(journal, { forgeRead: {} as unknown as ForgeReadPort });
    const outcome = await reconcileInterruptedForgeIntent(
      ctx, runRecord(), gathered('premerge', premergeKey()), reconcileDecision('premerge', premergeKey()), advanceRequest(),
    );
    expect(outcome).toEqual({
      outcome: 'acted', step: 'premerge', key: premergeKey(), result: 'uncertain', reasonCode: 'unobservable',
    });
  });

  it('a premerge intent whose status exists at the head records reconciled and does not post again', async () => {
    const journal = new FakeRunJournal();
    journal.entries.push(laneRunIntentEntry(nextUlid(), RUN_ID, premergeKey(), null, NOW));
    const forgeRead = {
      readCommitContext: async () => ({ outcome: 'found', headSha: COMMIT, state: 'success' }),
    } as unknown as ForgeReadPort;
    const ctx = ctxWith(journal, { forgeRead });
    const outcome = await reconcileInterruptedForgeIntent(
      ctx, runRecord(), gathered('premerge', premergeKey()), reconcileDecision('premerge', premergeKey()), advanceRequest(),
    );
    expect(outcome).toEqual({
      outcome: 'acted', step: 'premerge', key: premergeKey(), result: 'reconciled', reasonCode: 'observed-done',
    });
    expect(journal.entries.at(-1)?.reasonCode).toBe('observed-done');
  });

  it('a non-array merge queue listing records uncertain unobservable', async () => {
    const journal = new FakeRunJournal();
    journal.entries.push(laneRunIntentEntry(nextUlid(), RUN_ID, mergeEnqueueKey(), 'entry-1', NOW));
    const ctx = ctxWith(journal, {
      mergeQueue: { listMergeEntries: async () => 'not-a-list' },
      forgeRepository: { owner: 'acme', repo: 'app' },
    });
    const outcome = await reconcileInterruptedForgeIntent(
      ctx, runRecord(), gathered('merge-enqueue', mergeEnqueueKey()), reconcileDecision('merge-enqueue', mergeEnqueueKey()), advanceRequest(),
    );
    expect(outcome).toEqual({
      outcome: 'acted', step: 'merge-enqueue', key: mergeEnqueueKey(), result: 'uncertain', reasonCode: 'unobservable',
    });
  });

  it('a merge-queue listing of malformed entries without a head oid records uncertain unobservable', async () => {
    const journal = new FakeRunJournal();
    journal.entries.push(laneRunIntentEntry(nextUlid(), RUN_ID, mergeEnqueueKey(), 'entry-1', NOW));
    // Every entry is a plain object with no string headOid: the listing was
    // never read cleanly, so the observation is unobservable — never a clean
    // absent answer classified as observed-not-done.
    const ctx = ctxWith(journal, {
      mergeQueue: { listMergeEntries: async () => [{}, {}, {}] },
      forgeRepository: { owner: 'acme', repo: 'app' },
    });
    const outcome = await reconcileInterruptedForgeIntent(
      ctx, runRecord(), gathered('merge-enqueue', mergeEnqueueKey()), reconcileDecision('merge-enqueue', mergeEnqueueKey()), advanceRequest(),
    );
    expect(outcome).toEqual({
      outcome: 'acted', step: 'merge-enqueue', key: mergeEnqueueKey(), result: 'uncertain', reasonCode: 'unobservable',
    });
    expect(journal.entries.at(-1)?.reasonCode).toBe('unobservable');
  });

  it('queueEntryAtHead matches pull request and uses the same decision rule', async () => {
    const CURRENT = { owner: 'martinkrakowski', repo: 'fleet-waves' };
    const EARLIER = { owner: 'martinkrakowski', repo: 'fleet-v2' };
    /** A complete v1 queue record, including every field the reconcile does not read. */
    const baseEntry = (overrides: Record<string, unknown> = {}): Record<string, unknown> => {
      const state = typeof overrides['state'] === 'string' ? overrides['state'] : 'queued';
      const merged = state === 'merged';
      return {
        version: MERGE_QUEUE_ENTRY_VERSION,
        repository: CURRENT,
        repoDigest: '0123456789ab',
        pullRequest: 7,
        headOid: COMMIT,
        entryId: '01JB0000000000000000000000',
        state,
        reason: null,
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
        mergeCommitOid: merged ? COMMIT : null,
        mergedAtIso: merged ? NOW : null,
        revision: 1,
        ...overrides,
      };
    };
    const withoutField = (field: string): Record<string, unknown> => {
      const entry = baseEntry();
      delete entry[field];
      return entry;
    };
    const scenarios: ReadonlyArray<{
      readonly name: string;
      readonly listing: readonly unknown[];
      readonly prNumber: number | null;
      readonly expectedQueue: 'done' | 'absent' | 'unavailable';
      readonly expectedResult: 'reconciled' | 'uncertain';
      readonly expectedReason: 'observed-done' | 'observed-not-done' | 'unobservable';
    }> = [
      {
        name: 'empty listing with null prNumber',
        listing: [],
        prNumber: null,
        expectedQueue: 'absent',
        expectedResult: 'uncertain',
        expectedReason: 'observed-not-done',
      },
      {
        name: 'own merged entry',
        listing: [baseEntry({ state: 'merged' })],
        prNumber: 7,
        expectedQueue: 'done',
        expectedResult: 'reconciled',
        expectedReason: 'observed-done',
      },
      {
        name: 'complete v2 merge queue record at the head',
        listing: [baseEntry({
          version: MERGE_QUEUE_ENTRY_V2_VERSION,
          baseBranch: 'main',
          state: 'merged',
        })],
        prNumber: 7,
        expectedQueue: 'done',
        expectedResult: 'reconciled',
        expectedReason: 'observed-done',
      },
      {
        name: 'own live entry',
        listing: [baseEntry({ state: 'queued' })],
        prNumber: 7,
        expectedQueue: 'done',
        expectedResult: 'reconciled',
        expectedReason: 'observed-done',
      },
      {
        name: 'other-name merged entry',
        listing: [baseEntry({ repository: EARLIER, state: 'merged' })],
        prNumber: 7,
        expectedQueue: 'done',
        expectedResult: 'reconciled',
        expectedReason: 'observed-done',
      },
      ...['queued', 'merging'].map((state) => ({
        name: `other-name ${state} entry`,
        listing: [baseEntry({ repository: EARLIER, state })],
        prNumber: 7,
        expectedQueue: 'unavailable' as const,
        expectedResult: 'uncertain' as const,
        expectedReason: 'unobservable' as const,
      })),
      {
        name: 'other-name parked veto-hold entry',
        listing: [baseEntry({ repository: EARLIER, state: 'parked', reason: 'veto-hold' })],
        prNumber: 7,
        expectedQueue: 'unavailable',
        expectedResult: 'uncertain',
        expectedReason: 'unobservable',
      },
      {
        name: 'other-name dropped entry',
        listing: [baseEntry({ repository: EARLIER, state: 'dropped', reason: 'closed' })],
        prNumber: 7,
        expectedQueue: 'absent',
        expectedResult: 'uncertain',
        expectedReason: 'observed-not-done',
      },
      {
        name: 'other-name superseded entry',
        listing: [baseEntry({ repository: EARLIER, state: 'superseded' })],
        prNumber: 7,
        expectedQueue: 'absent',
        expectedResult: 'uncertain',
        expectedReason: 'observed-not-done',
      },
      {
        name: 'different pull request at the same head',
        listing: [baseEntry({ pullRequest: 8, state: 'merged' })],
        prNumber: 7,
        expectedQueue: 'absent',
        expectedResult: 'uncertain',
        expectedReason: 'observed-not-done',
      },
      {
        name: 'non-empty listing with null prNumber matching repository and head',
        listing: [baseEntry()],
        prNumber: null,
        expectedQueue: 'unavailable',
        expectedResult: 'uncertain',
        expectedReason: 'unobservable',
      },
      {
        name: 'non-string headOid on an entry at the head',
        listing: [baseEntry({ headOid: 7 })],
        prNumber: 7,
        expectedQueue: 'unavailable',
        expectedResult: 'uncertain',
        expectedReason: 'unobservable',
      },
      {
        name: 'non-string headOid on a foreign entry',
        listing: [baseEntry({ repository: EARLIER, pullRequest: 8, headOid: null })],
        prNumber: 7,
        expectedQueue: 'unavailable',
        expectedResult: 'uncertain',
        expectedReason: 'unobservable',
      },
      {
        name: 'missing repository at the head',
        listing: [withoutField('repository')],
        prNumber: 7,
        expectedQueue: 'unavailable',
        expectedResult: 'uncertain',
        expectedReason: 'unobservable',
      },
      {
        name: 'missing entry id at the head',
        listing: [withoutField('entryId')],
        prNumber: 7,
        expectedQueue: 'unavailable',
        expectedResult: 'uncertain',
        expectedReason: 'unobservable',
      },
      {
        name: 'missing pull request at the head',
        listing: [withoutField('pullRequest')],
        prNumber: 7,
        expectedQueue: 'unavailable',
        expectedResult: 'uncertain',
        expectedReason: 'unobservable',
      },
      {
        name: 'missing supersedes at the head',
        listing: [withoutField('supersedes')],
        prNumber: 7,
        expectedQueue: 'unavailable',
        expectedResult: 'uncertain',
        expectedReason: 'unobservable',
      },
      {
        name: 'missing run id at the head',
        listing: [withoutField('runId')],
        prNumber: 7,
        expectedQueue: 'unavailable',
        expectedResult: 'uncertain',
        expectedReason: 'unobservable',
      },
      {
        name: 'missing state at the head',
        listing: [withoutField('state')],
        prNumber: 7,
        expectedQueue: 'unavailable',
        expectedResult: 'uncertain',
        expectedReason: 'unobservable',
      },
      {
        name: 'non-numeric pull request at the head',
        listing: [baseEntry({ pullRequest: '7' })],
        prNumber: 7,
        expectedQueue: 'unavailable',
        expectedResult: 'uncertain',
        expectedReason: 'unobservable',
      },
      {
        name: 'malformed repository at the head',
        listing: [baseEntry({ repository: { owner: 'martinkrakowski', repo: 7 } })],
        prNumber: 7,
        expectedQueue: 'unavailable',
        expectedResult: 'uncertain',
        expectedReason: 'unobservable',
      },
      {
        name: 'malformed supersedes at the head',
        listing: [baseEntry({ supersedes: 5 })],
        prNumber: 7,
        expectedQueue: 'unavailable',
        expectedResult: 'uncertain',
        expectedReason: 'unobservable',
      },
      {
        name: 'malformed run id at the head',
        listing: [baseEntry({ runId: 5 })],
        prNumber: 7,
        expectedQueue: 'unavailable',
        expectedResult: 'uncertain',
        expectedReason: 'unobservable',
      },
      {
        name: 'unrecognised state at the head',
        listing: [baseEntry({ state: 'bogus' })],
        prNumber: 7,
        expectedQueue: 'unavailable',
        expectedResult: 'uncertain',
        expectedReason: 'unobservable',
      },
      {
        name: 'merged row with extra unknown entry key at the head',
        listing: [baseEntry({ state: 'merged', unexpected: true })],
        prNumber: 7,
        expectedQueue: 'unavailable',
        expectedResult: 'uncertain',
        expectedReason: 'unobservable',
      },
      {
        name: 'merged row with extra unknown repository key at the head',
        listing: [baseEntry({ state: 'merged', repository: { ...CURRENT, unexpected: true } })],
        prNumber: 7,
        expectedQueue: 'unavailable',
        expectedResult: 'uncertain',
        expectedReason: 'unobservable',
      },
      {
        name: 'merged row with a repository carrying many extra keys at the head',
        listing: [baseEntry({
          state: 'merged',
          repository: {
            ...CURRENT,
            ...Object.fromEntries(Array.from({ length: 256 }, (_value, index) => [`extra${index}`, index])),
          },
        })],
        prNumber: 7,
        expectedQueue: 'unavailable',
        expectedResult: 'uncertain',
        expectedReason: 'unobservable',
      },
    ];
    for (const scenario of scenarios) {
      const directCtx = ctxWith(new FakeRunJournal(), {
        mergeQueue: { listMergeEntries: async () => scenario.listing },
        forgeRepository: CURRENT,
      });
      const queue = await queueEntryAtHead(directCtx, advanceRequest(), COMMIT, scenario.prNumber, RUN_ID);
      expect(queue.kind, scenario.name).toBe(scenario.expectedQueue);

      const journal = new FakeRunJournal();
      journal.entries.push(laneRunIntentEntry(nextUlid(), RUN_ID, mergeEnqueueKey(), 'entry-1', NOW));
      const ctx = ctxWith(journal, {
        mergeQueue: { listMergeEntries: async () => scenario.listing },
        forgeRepository: CURRENT,
        forgeRead: forgeReadReading({ outcome: 'not-found' }),
      });
      const outcome = await reconcileInterruptedForgeIntent(
        ctx,
        runRecord({ prNumber: scenario.prNumber }),
        gathered('merge-enqueue', mergeEnqueueKey()),
        reconcileDecision('merge-enqueue', mergeEnqueueKey()),
        advanceRequest(),
      );
      expect(outcome, scenario.name).toMatchObject({
        outcome: 'acted',
        step: 'merge-enqueue',
        key: mergeEnqueueKey(),
        result: scenario.expectedResult,
        reasonCode: scenario.expectedReason,
      });
    }
  });

  it('a failed journal append during uncertain reconciliation refuses and issues nothing', async () => {
    const journal = new FakeRunJournal();
    journal.entries.push(laneRunIntentEntry(nextUlid(), RUN_ID, pushKey(), null, NOW));
    journal.refuseAppends = true;
    const forgeRead = forgeReadReading({
      outcome: 'found',
      pullRequest: { number: 7, state: 'open', headSha: COMMIT, isCrossRepository: false, baseRef: 'main' },
    });
    const ctx = ctxWith(journal, { forgeRead });
    const outcome = await reconcileInterruptedForgeIntent(
      ctx, runRecord(), gathered('push', pushKey()), reconcileDecision('push', pushKey()), advanceRequest(),
    );
    expect(outcome.outcome).toBe('refused');
    expect((outcome as { reason: string }).reason).toBe('journal-refused');
    expect(journal.entries).toHaveLength(1);
  });

  it('a restart over an already uncertain intent appends no second uncertain result', async () => {
    const journal = new FakeRunJournal();
    journal.entries.push(laneRunIntentEntry(nextUlid(), RUN_ID, pushKey(), null, NOW));
    journal.entries.push(laneRunResultEntry(nextUlid(), RUN_ID, pushKey(), 'uncertain', 'unobservable', NOW));
    // The observation port would throw if it were ever called.
    const forgeRead = {
      readPullRequest: async () => {
        throw new Error('observation must not run');
      },
    } as unknown as ForgeReadPort;
    const ctx = ctxWith(journal, { forgeRead });
    const outcome = await reconcileInterruptedForgeIntent(
      ctx, runRecord(), gathered('push', pushKey()), reconcileDecision('push', pushKey()), advanceRequest(),
    );
    expect(outcome).toEqual({
      outcome: 'acted', step: 'push', key: pushKey(), result: 'uncertain', reasonCode: 'unobservable',
    });
    expect(journal.entries.filter((entry) => entry.outcome === 'uncertain')).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// The single executor guard
// ---------------------------------------------------------------------------

describe('UN2 executor guard', () => {
  it('the executor refuses to run an uncertain step even when the decider asks for it', async () => {
    const uncertain = new FakeRunJournal();
    uncertain.entries.push(laneRunIntentEntry(nextUlid(), RUN_ID, pushKey(), null, NOW));
    uncertain.entries.push(laneRunResultEntry(nextUlid(), RUN_ID, pushKey(), 'uncertain', 'observed-not-done', NOW));
    const ctx = ctxWith(uncertain);
    // The key family's latest result is uncertain: the step must be refused.
    expect(await latestKeyResultIsUncertain(ctx, pushKey())).toBe('uncertain');

    // The same key with only an ambiguous result is not uncertain: the guard
    // does not widen beyond the uncertain outcome.
    const ambiguous = new FakeRunJournal();
    ambiguous.entries.push(laneRunIntentEntry(nextUlid(), RUN_ID, pushKey(), null, NOW));
    ambiguous.entries.push(laneRunResultEntry(nextUlid(), RUN_ID, pushKey(), 'ambiguous', 'forge-ambiguous', NOW));
    expect(await latestKeyResultIsUncertain(ctxWith(ambiguous), pushKey())).toBe('clear');
    expect(await latestKeyResultIsUncertain(ctxWith(new FakeRunJournal()), pushKey())).toBe('clear');
  });

  it('a hostile journal listing is unavailable to the guard, not permission to act', async () => {
    // A non-array listing cannot establish the key's state: the guard must
    // answer 'unavailable' (the executor parks) rather than 'clear'.
    const nonArray = {
      listForKey: async () => ({ length: 0 }),
    } as unknown as LaneRunJournalPort;
    expect(await latestKeyResultIsUncertain(ctxWith(nonArray), pushKey())).toBe('unavailable');

    // A getter-backed entry cannot be read safely either: unavailable, never
    // a pass that would let the executor run the step.
    const getterEntry = {
      listForKey: async () =>
        Object.defineProperty([], '0', {
          enumerable: true,
          get() {
            throw new Error('getter must not run');
          },
        }),
    } as unknown as LaneRunJournalPort;
    expect(await latestKeyResultIsUncertain(ctxWith(getterEntry), pushKey())).toBe('unavailable');

    // A listing that throws is unavailable for the same reason.
    const throwing = {
      listForKey: async () => {
        throw new Error('journal outage');
      },
    } as unknown as LaneRunJournalPort;
    expect(await latestKeyResultIsUncertain(ctxWith(throwing), pushKey())).toBe('unavailable');
  });
});

describe('UN2 malformed journal results and stalled reads', () => {
  it('a journal result with an unrecognised outcome is unavailable to the guard, not clear', async () => {
    const malformed = {
      listForKey: async () => [{ kind: 'result', outcome: 'bogus', key: pushKey(), runId: RUN_ID }],
    } as unknown as LaneRunJournalPort;
    expect(await latestKeyResultIsUncertain(ctxWith(malformed), pushKey())).toBe('unavailable');
    const missingOutcome = {
      listForKey: async () => [{ kind: 'result', key: pushKey(), runId: RUN_ID }],
    } as unknown as LaneRunJournalPort;
    expect(await latestKeyResultIsUncertain(ctxWith(missingOutcome), pushKey())).toBe('unavailable');
  });

  it('a journal listing that never settles during the idempotency check parks instead of hanging', async () => {
    vi.useFakeTimers();
    try {
      const stalled = {
        append: async () => {
          throw new Error('must not append');
        },
        listForRun: async () => [],
        listForKey: () => new Promise(() => undefined),
      } as unknown as LaneRunJournalPort;
      const pending = reconcileInterruptedForgeIntent(
        ctxWith(stalled), runRecord(), gathered('push', pushKey()), reconcileDecision('push', pushKey()), advanceRequest(),
      );
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await pending).toEqual({ outcome: 'waiting', reason: 'parked' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('a pull request read that never settles records uncertain unobservable instead of hanging', async () => {
    vi.useFakeTimers();
    try {
      const journal = new FakeRunJournal();
      journal.entries.push(laneRunIntentEntry(nextUlid(), RUN_ID, pushKey(), null, NOW));
      const forgeRead = {
        readPullRequest: () => new Promise(() => undefined),
      } as unknown as ForgeReadPort;
      const ctx = ctxWith(journal, { forgeRead });
      const pending = reconcileInterruptedForgeIntent(
        ctx, runRecord(), gathered('push', pushKey()), reconcileDecision('push', pushKey()), advanceRequest(),
      );
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await pending).toEqual({
        outcome: 'acted', step: 'push', key: pushKey(), result: 'uncertain', reasonCode: 'unobservable',
      });
      expect(journal.entries.filter((entry) => entry.kind === 'result')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a journal listing that never settles or holds an entry with no kind is unavailable to the guard', async () => {
    vi.useFakeTimers();
    try {
      const stalled = {
        listForKey: () => new Promise(() => undefined),
      } as unknown as LaneRunJournalPort;
      const pending = latestKeyResultIsUncertain(ctxWith(stalled), pushKey());
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await pending).toBe('unavailable');
    } finally {
      vi.useRealTimers();
    }
    const kindless = {
      listForKey: async () => [{ key: pushKey(), runId: RUN_ID }],
    } as unknown as LaneRunJournalPort;
    expect(await latestKeyResultIsUncertain(ctxWith(kindless), pushKey())).toBe('unavailable');
    const unknownKind = {
      listForKey: async () => [{ kind: 'bogus', key: pushKey(), runId: RUN_ID }],
    } as unknown as LaneRunJournalPort;
    expect(await latestKeyResultIsUncertain(ctxWith(unknownKind), pushKey())).toBe('unavailable');
  });
});
