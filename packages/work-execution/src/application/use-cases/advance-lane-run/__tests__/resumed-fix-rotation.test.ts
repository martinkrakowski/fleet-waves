/**
 * A resumed salvage run's round 0 runs on the fix chain: its seat is chosen,
 * barred and rotated there, the replacement keeps the resumed head, and the
 * fix cursor — never the first-pass one — is raised. Stores are the in-memory
 * adapters; the runner, brief and review ports are fakes.
 */
import { isProxy } from 'node:util/types';
import { describe, expect, it } from 'vitest';

import type { AttemptRecord, WorkOrderRecord } from '../../../../domain/execution-records.js';
import { LaneRun } from '../../../../domain/entities/LaneRun.js';
import type { LaneRunRecord } from '../../../../domain/lane-run-records.js';
import { buildLaneRunStepKey } from '../../../../domain/lane-run-keys.js';
import { ORIGINAL_BRIEF_MARKER } from '../../../../domain/lane-run-handover.js';
import {
  laneRunConductEntry,
  laneRunIntentEntry,
  laneRunResultEntry,
  type LaneRunResultReasonCode,
} from '../../../../domain/lane-run-step-facts.js';
import { AttemptRepositoryAdapter } from '../../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { AdvanceLaneRunUseCase } from '../../AdvanceLaneRunUseCase.use-case.js';
import type { AdvanceLaneRunDependencies } from '../../AdvanceLaneRunUseCase.use-case.js';
import { DispatchAttemptUseCase } from '../../DispatchAttemptUseCase.use-case.js';
import type { DispatchAttemptRequest } from '../../../ports/in/DispatchAttemptPort.in-port.js';
import { PrepareFixAttemptUseCase } from '../../PrepareFixAttemptUseCase.use-case.js';
import { simpleDeterministicHexDigest } from '../../PrepareBriefPackageUseCase.use-case.js';
import type { PrepareFixAttemptRequest } from '../../../ports/in/PrepareFixAttemptPort.in-port.js';
import type { ExecutionRunnerPort } from '../../../ports/out/ExecutionRunnerPort.out-port.js';
import type { SeatBarRole } from '../../free-seat-eligibility.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-12-01T10:00:00.000Z';
const LATER = '2026-12-01T10:01:00.000Z';
const HOLDER = 'driver';
const BASE_COMMIT = 'a'.repeat(40);
const RESUMED_HEAD = 'b'.repeat(40);
const PROSE = '# Task\n\nFix it.\n';
/** The resumed attempt's frozen brief is a fix handover that carries the original task brief. */
const ORIGINAL_BRIEF_HEADER = '## Original brief (task reference; the numbered items above take priority)';
const RESUMED_PROSE = '# Fix round\n\n1. example fix\n\n' +
  ORIGINAL_BRIEF_MARKER + '\n\n' + ORIGINAL_BRIEF_HEADER + '\n\n' + PROSE;

type Seat = { id: string; model: string; tool: string };

const FIX_A: Seat = { id: 'fx-a', model: 'fix-model-a', tool: 'opencode' };
const FIX_B: Seat = { id: 'fx-b', model: 'fix-model-b', tool: 'opencode' };
const FIX_C: Seat = { id: 'fx-c', model: 'fix-model-c', tool: 'opencode' };
const FIRST_PASS: readonly Seat[] = [{ id: 'fp-1', model: 'model-example-1', tool: 'opencode' }];
const REVIEW: readonly Seat[] = [{ id: 'rev-1', model: 'review-model-1', tool: 'opencode' }];

function seatPlan(fix: readonly Seat[]) {
  return { version: 1 as const, 'first-pass': [...FIRST_PASS], fix: [...fix], review: [...REVIEW] };
}

const ASSIGNMENT = { model: 'model-example-1', variant: 'default', fallbackModel: 'fallback-model', seatTool: 'opencode' };

function manifestText(): string {
  return JSON.stringify({
    workOrderId: 'wo-example-1',
    projectId: 'project-example-1',
    taskId: 'task-example-1',
    laneId: 'lane-example-1',
    repository: 'example/repo',
    baseCommit: BASE_COMMIT,
    policyRevision: 'policy-example-1',
    modelAssignment: ASSIGNMENT,
    independentReviewer: 'review-model-1',
    ownedPaths: ['src'],
    allowedPathPrefixes: ['src'],
    permissions: ['filesystem:worktree'],
    acceptanceChecks: ['check-1'],
    acceptanceSpec: { commitRequired: true, diffCheck: true, commands: [{ argv: ['corepack', 'yarn', 'build'] }] },
    stepLimit: 100,
    timeLimitSeconds: 2700,
    resourceBounds: { cpu: '2' },
    expectedArtifacts: [],
    ownerDecisionReferences: [],
  });
}

const MANIFEST = manifestText();
const DIGEST = simpleDeterministicHexDigest(RESUMED_PROSE + '\n' + MANIFEST);

/** The run's one attempt: the resumed round-0 fix attempt the salvage handed over. */
function resumedAttempt(fix: readonly Seat[], mode: 'seat-failed' | 'fixing'): AttemptRecord {
  const seat = fix[0]!;
  return {
    id: 'attempt-resumed',
    workOrderId: 'wo-example-1',
    kind: 'fix',
    fixNumber: 1,
    priorAttemptId: null,
    resumedFromHead: RESUMED_HEAD,
    worktreePath: '/tmp/opencode/wo-example-1/wt-example-1',
    baseCommit: BASE_COMMIT,
    state: mode === 'fixing' ? 'collected' : 'cancelled',
    outcome: null,
    revision: 0,
    briefDigest: DIGEST,
    briefPackagePath: '.lane/brief-package',
    sessionId: mode === 'fixing' ? 'session-example-1' : null,
    completionReceipt:
      mode === 'fixing'
        ? {
            attemptId: 'attempt-resumed',
            sessionId: 'session-example-1',
            endedAtIso: NOW,
            authoritative: true,
            exitStatus: 0,
            stoppedByRequest: false,
          }
        : null,
    artifacts:
      mode === 'fixing'
        ? { headCommit: RESUMED_HEAD, commitsSinceBase: [RESUMED_HEAD], collectedArtifactPaths: [], notes: 'present' }
        : null,
    runner: {
      kind: 'opencode',
      remotePort: 4166,
      host: 'lane-alias-example',
      hostName: 'lane-host-example',
      agent: null,
      model: null,
      variant: null,
    },
    seatPlan: seatPlan(fix),
    seatSelection: {
      role: 'fix',
      seatIndex: 0,
      seatId: seat.id,
      model: seat.model,
      tool: 'opencode',
      variant: null,
      agent: null,
    },
    stopReason: mode === 'fixing' ? 'none' : 'rate-limited',
    createdAtIso: NOW,
    updatedAtIso: NOW,
  };
}

const WORK_ORDER: WorkOrderRecord = {
  id: 'wo-example-1',
  projectId: 'project-example-1',
  taskId: 'task-example-1',
  laneId: 'lane-example-1',
  repository: 'example/repo',
  baseCommit: BASE_COMMIT,
  ownedPaths: [],
  policyRevision: 'policy-example-1',
  prerequisiteWorkOrderIds: [],
  state: 'reviewing',
  revision: 1,
  createdAtIso: NOW,
  updatedAtIso: NOW,
};

interface HarnessOptions {
  readonly fix: readonly Seat[];
  /** `seat-failed`: the resumed attempt is cancelled; `fixing`: it collected and the review failed. */
  readonly mode: 'seat-failed' | 'fixing';
  /** The free-seat bar's answer per role; a seat turned off only for fixes bars the fix chain alone. */
  readonly barForFix?: readonly string[];
  /** Wire the real dispatch use case with in-memory ports instead of the refusing fake. */
  readonly realDispatch?: boolean;
}

async function makeHarness(options: HarnessOptions) {
  const attempt = resumedAttempt(options.fix, options.mode);
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attemptRepo = new AttemptRepositoryAdapter();
  const executionJournal = new ExecutionJournalAdapter();
  const created = LaneRun.create({
    version: 1,
    runId: RUN_ID,
    workOrderId: 'wo-example-1',
    tier: 2,
    seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': null, fix: 0, review: null },
    round: 0,
    attemptIds: [attempt.id],
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: 'policy-example-1',
  });
  if (!created.success) {
    throw new Error('fixture must be a valid run: ' + JSON.stringify(created));
  }
  await runRepo.create(created.value.toRecord());
  await runRepo.acquireLease(RUN_ID, {
    holderId: HOLDER,
    observedFence: 0,
    leaseUntilIso: '2026-12-01T10:05:00.000Z',
    nowIso: NOW,
  });
  await attemptRepo.saveAttempt(attempt);

  let nextId = 0;
  const newUlid = () => '01JB00000000000000000000' + String(nextId++).padStart(2, '0');
  if (options.mode === 'fixing') {
    const key = buildLaneRunStepKey({
      runId: RUN_ID, round: 0, step: 'code-review', seatIndex: 0, attemptOrdinal: null,
      head12: RESUMED_HEAD.slice(0, 12), retry: null,
    });
    if (!key.ok) {
      throw new Error('fixture must build a key');
    }
    await runJournal.append(laneRunIntentEntry(newUlid(), RUN_ID, key.key, 'review-' + newUlid(), NOW));
    await runJournal.append(
      laneRunResultEntry(newUlid(), RUN_ID, key.key, 'completed', 'review-failed' as LaneRunResultReasonCode, NOW, null),
    );
  }
  await runJournal.append(laneRunConductEntry(newUlid(), RUN_ID, options.mode, NOW, null));

  const fixRequests: PrepareFixAttemptRequest[] = [];
  const briefRequests: { readonly proseMarkdown?: string }[] = [];
  const barRoles: SeatBarRole[] = [];
  const dispatchInspections: { worktreePath: string; baseCommit: string }[] = [];
  const startedAttempts: string[] = [];
  const prepareFix = new PrepareFixAttemptUseCase({ attemptRepo });
  const realDispatch = new DispatchAttemptUseCase({
    workOrderRepo: { findWorkOrderById: async (id: string) => (id === WORK_ORDER.id ? WORK_ORDER : null) },
    attemptRepo,
    journal: executionJournal,
    workspace: {
      inspectWorktree: async (request: { worktreePath: string; baseCommit: string }) => {
        dispatchInspections.push({ worktreePath: request.worktreePath, baseCommit: request.baseCommit });
        return {
          worktreePath: request.worktreePath,
          checkedOutCommit: RESUMED_HEAD,
          matchesBaseCommit: request.baseCommit === RESUMED_HEAD,
          uncommittedPaths: [],
          untrackedPaths: [],
          residueFromEarlierAttempts: [],
          missingExpectedArtifacts: [],
        };
      },
      readWorktreeFile: async (_worktreePath: string, relativePath: string) =>
        relativePath.endsWith('-manifest.json') ? MANIFEST : RESUMED_PROSE,
    },
    runner: {
      describeRunner: () => ({
        kind: 'opencode' as const, hostName: 'lane-host-example', host: null,
        remotePort: 4166, agent: null, model: null, variant: null,
      }),
      describeCapabilities: () => ({
        filesystemScope: 'scoped-worktree' as const, networkEgressRestricted: true,
        cpuAndMemoryLimited: true, processTreeTermination: true,
        authoritativeCompletion: true, artifactPersistence: true,
      }),
      startSession: async (request: { attemptId: string }) => {
        startedAttempts.push(request.attemptId);
        return { outcome: 'started' as const, sessionId: 'session-' + request.attemptId };
      },
    },
  } as never);

  const deps: AdvanceLaneRunDependencies = {
    runRepo,
    runJournal,
    attemptRepo,
    executionJournal,
    artifactPort: {
      readChangedPaths: async () => ['src/ex.ts'],
      readBriefManifest: async () => MANIFEST,
      readBriefFile: async () => RESUMED_PROSE,
      verifyArtifactManifest: async () => ({ outcome: 'sealed' }) as never,
    },
    reconcileAttempt: { reconcileAttempt: async () => ({ outcome: 'refused', reason: 'unused' }) as never },
    admission: { admit: async () => ({ outcome: 'admitted' }) },
    cancelPreparedAttempt: { cancelPreparedAttempt: async () => ({ outcome: 'refused', reason: 'not-prepared' }) as never },
    runnerForAttempt: {
      runnerForAttempt: () => ({
        ok: true,
        runner: { inspectWorktreeRun: async () => ({ state: 'idle' }) } as unknown as ExecutionRunnerPort,
      }),
    },
    newUlid,
    sameModelFamily: (left, right) => left === right,
    workOrderRepo: { findWorkOrderById: async () => WORK_ORDER },
    reviewRequest: {
      requestReview: async () => {
        throw new Error('no review is requested in these tests');
      },
      findReviewReceipt: async (request) => ({
        outcome: 'found',
        receipt: {
          receiptId: 'rcpt-' + request.requestId,
          requestId: request.requestId,
          kind: 'code-review',
          reviewerModel: 'review-model-1',
          candidateHeadSha: RESUMED_HEAD,
          verdict: 'failed',
          findings: [{ findingId: 'f-1', severity: 'blocker', summary: 'fix it', filePath: 'src/ex.ts', line: 1 }],
        },
      }),
      findLatestReceiptOfKind: async () => ({ outcome: 'not-found' }),
    },
    prepareFixAttempt: {
      prepareFixAttempt: async (request, freezeBrief) => {
        fixRequests.push(request);
        return prepareFix.prepareFixAttempt(request, freezeBrief);
      },
    },
    prepareBrief: {
      prepareBriefPackage: async (request) => {
        briefRequests.push(request as { readonly proseMarkdown?: string });
        return {
          outcome: 'prepared',
          prepared: {
            attemptId: 'attemptId' in request && typeof request.attemptId === 'string' ? request.attemptId : '',
            briefDigest: simpleDeterministicHexDigest((request as { proseMarkdown?: string }).proseMarkdown + '\n' + MANIFEST),
            prosePath: '.lane/brief.md',
            manifestPath: '.lane/brief-manifest.json',
            selectedKnowledgeVersions: [],
          },
        };
      },
      previewBriefPackage: async () => {
        throw new Error('no preview in these tests');
      },
    },
    dispatchAttempt: options.realDispatch
      ? realDispatch
      : {
          // A start the runner refuses: the attempt is saved cancelled with its stop reason.
          dispatchAttempt: async (request) => {
            const latest = (await attemptRepo.findAttemptById(request.attemptId)) as AttemptRecord;
            await attemptRepo.saveAttempt({
              ...latest,
              revision: (latest.revision ?? 0) + 1,
              state: 'cancelled',
              outcome: 'stopped',
              stopReason: 'rate-limited',
            });
            return { outcome: 'refused', reason: 'runner refused the start' };
          },
        },
    ...(options.barForFix === undefined
      ? {}
      : {
          freeSeatBar: (async (_workOrderId: string, role?: SeatBarRole) => {
            barRoles.push(role ?? ('none' as SeatBarRole));
            return role === 'fix' ? [...options.barForFix!] : [];
          }) as AdvanceLaneRunDependencies['freeSeatBar'],
        }),
    isProxy,
  };

  const advance = () =>
    new AdvanceLaneRunUseCase(deps).advanceLaneRun({
      runId: RUN_ID,
      lease: { holderId: HOLDER, fence: 1 },
      halted: false,
      nowIso: LATER,
    });
  const runRecord = async () => (await runRepo.get(RUN_ID)) as LaneRunRecord;
  const latestSavedAttempt = async () => {
    const record = await runRecord();
    return (await attemptRepo.findAttemptById(record.attemptIds[record.attemptIds.length - 1]!)) as AttemptRecord;
  };
  /** Admit the prepared attempt, so the next advance dispatches it. */
  const admit = async (attemptId: string) => {
    await executionJournal.saveCapacityReservation({
      id: newUlid(),
      attemptId,
      hostId: 'host-example-1',
      slotIndex: 0,
      held: true,
      seatTool: 'opencode',
      reservedAtIso: NOW,
      releasedAtIso: null,
    });
  };

  return {
    deps, resumed: attempt, advance, runRecord, latestSavedAttempt, admit,
    fixRequests, briefRequests, barRoles, dispatchInspections, startedAttempts,
  };
}

describe('the fix seats of a resumed run', () => {
  it('pivots round-0 resumed fix attempt onto the next fix seat and updates cursors.fix', async () => {
    const harness = await makeHarness({ fix: [FIX_A, FIX_B], mode: 'seat-failed' });
    expect(await harness.advance()).toMatchObject({ outcome: 'acted', step: 'prepare', result: 'completed', reasonCode: 'prepared' });
    const replacement = await harness.latestSavedAttempt();
    expect(replacement).toMatchObject({
      kind: 'fix',
      fixNumber: 2,
      priorAttemptId: 'attempt-resumed',
      resumedFromHead: RESUMED_HEAD,
      seatSelection: { role: 'fix', seatIndex: 1, seatId: FIX_B.id },
    });
    // The dispatch raises the fix cursor; the first-pass cursor the run never set stays null.
    await harness.admit(replacement.id);
    await harness.advance();
    expect(await harness.runRecord()).toMatchObject({ round: 0, cursors: { 'first-pass': null, fix: 1, review: null } });
  });

  it('prepares a round-1 follow-up fix attempt after a resumed round-0 fix attempt collects, extracting the original brief and advancing fix seats', async () => {
    const harness = await makeHarness({ fix: [FIX_A, FIX_B], mode: 'fixing' });
    expect(await harness.advance()).toMatchObject({ outcome: 'acted', step: 'prepare', result: 'completed', reasonCode: 'prepared' });
    expect(harness.fixRequests[0]).toMatchObject({ workOrderId: 'wo-example-1', priorAttemptId: 'attempt-resumed' });
    const followUp = await harness.latestSavedAttempt();
    expect(followUp).toMatchObject({
      kind: 'fix',
      fixNumber: 2,
      priorAttemptId: 'attempt-resumed',
      seatSelection: { role: 'fix', seatIndex: 1, seatId: FIX_B.id },
    });
    expect(followUp.resumedFromHead).toBeUndefined();
    expect(harness.briefRequests[0]?.proseMarkdown).toContain(PROSE);
  });

  it('does not pick a seat turned off for fixes at round 0 of a resumed run', async () => {
    const harness = await makeHarness({ fix: [FIX_A, FIX_B, FIX_C], mode: 'seat-failed', barForFix: [FIX_B.id] });
    expect(await harness.advance()).toMatchObject({ outcome: 'acted', step: 'prepare', result: 'completed', reasonCode: 'prepared' });
    expect(harness.barRoles).toEqual(['fix']);
    const replacement = await harness.latestSavedAttempt();
    expect(replacement.seatSelection).toMatchObject({ role: 'fix', seatIndex: 2, seatId: FIX_C.id });
  });

  it('parks a resumed run when no fix seat is left', async () => {
    const harness = await makeHarness({ fix: [FIX_A], mode: 'seat-failed' });
    expect(await harness.advance()).toMatchObject({ outcome: 'parked', reason: 'seat-plan-exhausted' });
    // Fails closed: no first-pass seat is used, so no attempt is prepared at all.
    expect((await harness.runRecord()).attemptIds).toEqual(['attempt-resumed']);
    expect(harness.fixRequests).toHaveLength(0);
    expect(harness.briefRequests).toHaveLength(0);
  });

  it('replays a resumed round-0 fix attempt and its pivot through the real DispatchAttemptUseCase', async () => {
    const seats: readonly Seat[] = [
      { id: 'fx-replay-a', model: ASSIGNMENT.model, tool: 'opencode' },
      { id: 'fx-replay-b', model: ASSIGNMENT.model, tool: 'opencode' },
    ];
    const harness = await makeHarness({ fix: seats, mode: 'seat-failed', realDispatch: true });
    const dispatchRequest = (attemptId: string): DispatchAttemptRequest => ({
      attemptId,
      workOrderId: WORK_ORDER.id,
      worktreePath: harness.resumed.worktreePath,
      briefPackagePath: '.lane/brief.md',
      briefDigest: DIGEST,
      baseCommit: BASE_COMMIT,
      stepLimit: 100,
      timeLimitSeconds: 2700,
      nowIso: LATER,
    });
    const seeded = (await harness.deps.attemptRepo.findAttemptById(harness.resumed.id)) as AttemptRecord;
    await harness.deps.attemptRepo.saveAttempt({
      ...seeded, state: 'intent-recorded', revision: (seeded.revision ?? 0) + 1,
    });
    await harness.admit(harness.resumed.id);

    const first = await harness.deps.dispatchAttempt!.dispatchAttempt(dispatchRequest(harness.resumed.id));
    expect(first).toMatchObject({ outcome: 'started', sessionId: 'session-attempt-resumed' });

    // The first seat fails on the resumed head; the pivot onto the next fix seat dispatches on that same head.
    const failed = (await harness.deps.attemptRepo.findAttemptById(harness.resumed.id)) as AttemptRecord;
    await harness.deps.attemptRepo.saveAttempt({
      ...failed,
      state: 'cancelled',
      outcome: 'stopped',
      stopReason: 'none',
      revision: (failed.revision ?? 0) + 1,
    });
    expect(await harness.advance()).toMatchObject({
      outcome: 'acted', step: 'prepare', result: 'completed', reasonCode: 'prepared',
    });
    const pivot = await harness.latestSavedAttempt();
    expect(pivot).toMatchObject({
      kind: 'fix', fixNumber: 2, priorAttemptId: 'attempt-resumed', resumedFromHead: RESUMED_HEAD,
      seatSelection: { role: 'fix', seatIndex: 1, seatId: 'fx-replay-b' },
    });
    await harness.admit(pivot.id);
    const second = await harness.deps.dispatchAttempt!.dispatchAttempt(dispatchRequest(pivot.id));
    expect(second).toMatchObject({ outcome: 'started', sessionId: 'session-' + pivot.id });
    expect(harness.startedAttempts).toEqual(['attempt-resumed', pivot.id]);
    expect(harness.dispatchInspections).toEqual([
      { worktreePath: harness.resumed.worktreePath, baseCommit: RESUMED_HEAD },
      { worktreePath: harness.resumed.worktreePath, baseCommit: RESUMED_HEAD },
    ]);
  });
});
