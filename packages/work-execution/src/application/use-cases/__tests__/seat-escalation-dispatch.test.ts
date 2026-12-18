/**
 * R7b2a: the round-2 escalation attempt is prepared and dispatched. A parked run at round 2
 * escalates once (`tryEscalatePark`); the `checkParkEscalation` decision (`seat`, `freshSession`,
 * bounded `findings`) rides on the saved record, the next advance prepares a FRESH fix attempt on
 * the escalation seat with the park findings handed over in the brief, and the dispatch targets that
 * seat with a conductor seat override. A failed escalation round re-parks finally: a second
 * escalation is refused. Stores are the real in-memory adapters; the runner, brief and review ports
 * are fakes. No runner, subprocess or network.
 *
 * Hostile input: `LaneRun.create` refuses every hostile `seatEscalation` (and `parked.findings`,
 * `attemptIds`) payload with the TYPED result `{ success: false, code: 'invalid' }` and never throws;
 * each hostile test names the category it pins and pairs it with a control that is accepted.
 */

import { isProxy } from 'node:util/types';
import { describe, expect, it } from 'vitest';

import type { AttemptRecord, WorkOrderRecord } from '../../../domain/execution-records.js';
import { LaneRun } from '../../../domain/entities/LaneRun.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import type { LaneRunStateValue } from '../../../domain/value-objects/LaneRunState.vo.js';
import { buildLaneRunStepKey } from '../../../domain/lane-run-keys.js';
import { checkParkEscalation } from '../../../domain/lane-run-transitions.js';
import { PARK_FINDINGS_MAX_COUNT } from '../../../domain/park-findings-view.js';
import { decideSeatEscalation } from '../../../domain/park-escalation.js';
import {
  laneRunConductEntry,
  laneRunIntentEntry,
  laneRunResultEntry,
  type LaneRunResultReasonCode,
} from '../../../domain/lane-run-step-facts.js';
import { simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';
import type { PrepareBriefPackageUseCaseRequest } from '../PrepareBriefPackageUseCase.use-case.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { ResumeLaneRunUseCase } from '../ResumeLaneRunUseCase.use-case.js';
import { AdvanceLaneRunUseCase } from '../AdvanceLaneRunUseCase.use-case.js';
import { PrepareFixAttemptUseCase } from '../PrepareFixAttemptUseCase.use-case.js';
import type { AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';
import { performFixPrepare } from '../advance-lane-run/review-fix.js';
import { appendRunIntent, appendRunResult } from '../advance-lane-run/step-context.js';
import type { AdvanceStepContext, GatheredLaneRunFacts } from '../advance-lane-run/step-context.js';
import type { AdvanceLaneRunRequest } from '../../ports/in/AdvanceLaneRunPort.in-port.js';
import type {
  FindReviewReceiptRequest,
  FindReviewReceiptResult,
  ReviewRequestFinding,
} from '../../ports/out/ReviewRequestPort.out-port.js';
import type {
  PrepareFixAttemptRequest,
  PrepareFixAttemptResult,
} from '../../ports/in/PrepareFixAttemptPort.in-port.js';
import type { DispatchAttemptRequest, DispatchAttemptResult } from '../../ports/in/DispatchAttemptPort.in-port.js';
import type { ExecutionRunnerPort } from '../../ports/out/ExecutionRunnerPort.out-port.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-10-27T10:00:00.000Z';
const LATER = '2026-10-27T10:01:00.000Z';
const LEASE_UNTIL = '2026-10-27T10:05:00.000Z';
const HOLDER = 'driver';
const COMMIT_A = 'a'.repeat(40);
const HEAD12_A = 'a'.repeat(12);
const COMMIT_B = 'b'.repeat(40);
const HEAD12_B = 'b'.repeat(12);
const WORKTREE = '/tmp/opencode/wo-example-1/wt-example-1';
const DEFAULT_PROSE = '# Task\n\nFix the acceptance problem.\n';
const ESCALATION_SEAT = 'fx-2';
const ATTEMPT_IDS = ['attempt-example-1', 'attempt-example-2', 'attempt-example-3'];

const FULL_MANIFEST_JSON = JSON.stringify({
  workOrderId: 'wo-example-1',
  projectId: 'project-example-1',
  taskId: 'task-example-1',
  laneId: 'lane-example-1',
  repository: 'example/repo',
  baseCommit: COMMIT_A,
  policyRevision: 'policy-example-1',
  modelAssignment: { model: 'model-example-1', variant: 'default', fallbackModel: 'fallback-model', seatTool: 'opencode' },
  independentReviewer: 'review-model-1',
  ownedPaths: ['packages/example/src'],
  allowedPathPrefixes: ['packages/example/src'],
  permissions: ['filesystem:worktree'],
  acceptanceChecks: ['check-1'],
  acceptanceSpec: { commitRequired: true, diffCheck: true, commands: [{ argv: ['corepack', 'yarn', 'build'] }] },
  stepLimit: 100,
  timeLimitSeconds: 2700,
  resourceBounds: { cpu: '2' },
  expectedArtifacts: [],
  ownerDecisionReferences: [],
  prNotes: { hardToUndo: 'undo', assumptions: 'assume', challengeThis: 'challenge' },
});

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
  fix: [
    { id: 'fx-1', model: 'fix-model-1', tool: 'opencode' },
    { id: 'fx-2', model: 'fix-model-2', tool: 'opencode' },
  ],
  review: [{ id: 'rev-1', model: 'review-model-1', tool: 'opencode' }],
};

const WORK_ORDER: WorkOrderRecord = {
  id: 'wo-example-1',
  projectId: 'project-example-1',
  taskId: 'task-example-1',
  laneId: 'lane-example-1',
  repository: 'example/repo',
  baseCommit: COMMIT_A,
  ownedPaths: [],
  policyRevision: 'policy-example-1',
  prerequisiteWorkOrderIds: [],
  state: 'reviewing',
  revision: 1,
  createdAtIso: NOW,
  updatedAtIso: NOW,
};

const CONDUCTED_RUNNER = {
  kind: 'opencode' as const,
  remotePort: 4166,
  host: 'lane-alias-example',
  hostName: 'lane-host-example',
  agent: null,
  model: null,
  variant: null,
};

const PARK_FINDING = {
  findingId: 'finding-park-1',
  severity: 'blocker' as const,
  summary: 'the park finding the escalation seat must fix',
  filePath: 'src/ex.ts',
  line: 4,
};

const PARKED_AT_ROUND_TWO = {
  reason: 'blocker-after-round-2' as const,
  qualifier: null,
  parkedFrom: 'code-review' as const,
  questionId: null,
  class: 'other' as const,
  findings: [PARK_FINDING],
};

function collectedAttempt(): AttemptRecord {
  return {
    id: 'attempt-example-1',
    workOrderId: 'wo-example-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: WORKTREE,
    baseCommit: COMMIT_A,
    state: 'collected',
    outcome: null,
    revision: 0,
    briefDigest: simpleDeterministicHexDigest(DEFAULT_PROSE + '\n' + FULL_MANIFEST_JSON),
    briefPackagePath: '.lane/brief-package',
    sessionId: null,
    completionReceipt: {
      attemptId: 'attempt-example-1',
      sessionId: 'session-example-1',
      endedAtIso: LATER,
      authoritative: true,
      exitStatus: 0,
      stoppedByRequest: false,
    },
    artifacts: {
      headCommit: COMMIT_A,
      commitsSinceBase: [COMMIT_A],
      collectedArtifactPaths: [],
      notes: 'present',
    },
    runner: CONDUCTED_RUNNER,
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
}

function runRecord(overrides: Record<string, unknown> = {}): LaneRunRecord {
  const result = LaneRun.create({ ...BASE_RECORD, ...overrides });
  expect(result.success).toBe(true);
  if (!result.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  return result.value.toRecord();
}

function makeUlidMinter(): () => string {
  let next = 0;
  return () => {
    const id = '01JB00000000000000000000' + String(next).padStart(2, '0');
    next += 1;
    return id;
  };
}

function stepKey(step: 'prepare' | 'dispatch' | 'code-review', round: number, seatIndex: number, attemptOrdinal: number | null, head12: string | null): string {
  const built = buildLaneRunStepKey({ runId: RUN_ID, round, step, seatIndex, attemptOrdinal, head12, retry: null });
  expect(built.ok).toBe(true);
  if (!built.ok) {
    throw new Error('fixture must build a step key');
  }
  return built.key;
}

interface Harness {
  readonly runRepo: LaneRunRepositoryAdapter;
  readonly runJournal: LaneRunJournalAdapter;
  readonly attemptRepo: AttemptRepositoryAdapter;
  readonly executionJournal: ExecutionJournalAdapter;
  readonly fixRequests: PrepareFixAttemptRequest[];
  readonly briefRequests: PrepareBriefPackageUseCaseRequest[];
  readonly dispatchRequests: DispatchAttemptRequest[];
  readonly deps: AdvanceLaneRunDependencies;
  setReceiptFindings(findings: readonly ReviewRequestFinding[]): void;
  setDispatchAnswer(answer: DispatchAttemptResult): void;
}

async function makeHarness(record: LaneRunRecord, attempts: readonly AttemptRecord[]): Promise<Harness> {
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attemptRepo = new AttemptRepositoryAdapter();
  const executionJournal = new ExecutionJournalAdapter();
  const fixRequests: PrepareFixAttemptRequest[] = [];
  const briefRequests: PrepareBriefPackageUseCaseRequest[] = [];
  const dispatchRequests: DispatchAttemptRequest[] = [];
  let prose: string | null = DEFAULT_PROSE;
  let receiptFindings: readonly ReviewRequestFinding[] = [];
  let dispatchAnswer: DispatchAttemptResult | null = null;

  expect((await runRepo.create(record)).outcome).toBe('saved');
  expect(
    (await runRepo.acquireLease(record.runId, { holderId: HOLDER, observedFence: 0, leaseUntilIso: LEASE_UNTIL, nowIso: NOW })).outcome,
  ).toBe('saved');
  for (const attempt of attempts) {
    await attemptRepo.saveAttempt(attempt);
  }
  // The real use case selects the seat, over its own copy of the prior.
  const scratch = new AttemptRepositoryAdapter();
  await scratch.saveAttempt(collectedAttempt());
  const prepareFix = new PrepareFixAttemptUseCase({ attemptRepo: scratch });

  const deps: AdvanceLaneRunDependencies = {
    runRepo,
    runJournal,
    attemptRepo,
    executionJournal,
    artifactPort: {
      readChangedPaths: async () => null,
      readBriefManifest: async () => FULL_MANIFEST_JSON,
      readBriefFile: async () => prose,
      verifyArtifactManifest: async () => ({ outcome: 'sealed' }) as never,
    },
    reconcileAttempt: {
      reconcileAttempt: async () => ({ outcome: 'refused', reason: 'unused' }) as never,
    },
    admission: { admit: async () => ({ outcome: 'admitted' }) },
    cancelPreparedAttempt: {
      cancelPreparedAttempt: async (request) => {
        const existing = await attemptRepo.findAttemptById(request.attemptId);
        if (existing === null || existing.state !== 'intent-recorded') {
          return { outcome: 'refused', reason: 'not-prepared' } as const;
        }
        const cancelled: AttemptRecord = {
          ...existing,
          revision: (existing.revision ?? 0) + 1,
          state: 'cancelled',
          outcome: 'stopped',
          updatedAtIso: request.nowIso,
        };
        await attemptRepo.saveAttempt(cancelled);
        return { outcome: 'cancelled', attempt: cancelled, capacity: 'none-held' as const };
      },
    },
    runnerForAttempt: {
      runnerForAttempt: () => ({
        ok: true,
        runner: { inspectWorktreeRun: async () => ({ state: 'idle' }) } as unknown as ExecutionRunnerPort,
      }),
    },
    newUlid: makeUlidMinter(),
    sameModelFamily: (left, right) => left === right,
    workOrderRepo: { findWorkOrderById: async () => WORK_ORDER },
    reviewRequest: {
      requestReview: async () => {
        throw new Error('no review is requested in these tests');
      },
      findReviewReceipt: async (request: FindReviewReceiptRequest): Promise<FindReviewReceiptResult> => ({
        outcome: 'found',
        receipt: {
          receiptId: 'rcpt-' + request.requestId,
          requestId: request.requestId,
          kind: 'code-review',
          reviewerModel: 'review-model-1',
          candidateHeadSha: COMMIT_A,
          verdict: 'failed',
          findings: receiptFindings,
        },
      }),
      findLatestReceiptOfKind: async () => ({ outcome: 'not-found' }),
    },
    prepareFixAttempt: {
      prepareFixAttempt: async (request): Promise<PrepareFixAttemptResult> => {
        fixRequests.push(request);
        const prepared = await prepareFix.prepareFixAttempt(request);
        if (prepared.outcome === 'prepared') {
          await attemptRepo.saveAttempt(prepared.attempt);
        }
        return prepared;
      },
    },
    prepareBrief: {
      prepareBriefPackage: async (placed) => {
        const request: PrepareBriefPackageUseCaseRequest = placed;
        briefRequests.push(request);
        if (typeof request.proseMarkdown === 'string') {
          prose = request.proseMarkdown;
        }
        return {
          outcome: 'prepared',
          prepared: {
            attemptId: request.attemptId ?? '',
            briefDigest: simpleDeterministicHexDigest(request.proseMarkdown + '\n' + FULL_MANIFEST_JSON),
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
    dispatchAttempt: {
      dispatchAttempt: async (request) => {
        dispatchRequests.push(request);
        if (dispatchAnswer !== null) {
          return dispatchAnswer;
        }
        const stored = await attemptRepo.findAttemptById(request.attemptId);
        return { outcome: 'started', attempt: stored as AttemptRecord, sessionId: 'session-escalation-1' };
      },
    },
    escalationSeat: ESCALATION_SEAT,
    isProxy,
  };

  return {
    runRepo,
    runJournal,
    attemptRepo,
    executionJournal,
    fixRequests,
    briefRequests,
    dispatchRequests,
    deps,
    setReceiptFindings: (findings) => {
      receiptFindings = findings;
    },
    setDispatchAnswer: (answer) => {
      dispatchAnswer = answer;
    },
  };
}

function advance(harness: Harness) {
  return new AdvanceLaneRunUseCase(harness.deps).advanceLaneRun({
    runId: RUN_ID,
    lease: { holderId: HOLDER, fence: 1 },
    halted: false,
    nowIso: LATER,
  });
}

async function conduct(
  harness: Harness,
  state: LaneRunStateValue,
  mode: 'escalation-seat' | null = null,
): Promise<void> {
  const appended = await harness.runJournal.append(
    laneRunConductEntry(harness.deps.newUlid(), RUN_ID, state, NOW, mode),
  );
  expect(appended.outcome).toBe('appended');
}

async function appendReviewFailure(harness: Harness): Promise<void> {
  const key = stepKey('code-review', 0, 0, null, HEAD12_A);
  const intent = await harness.runJournal.append(
    laneRunIntentEntry(harness.deps.newUlid(), RUN_ID, key, 'review-' + harness.deps.newUlid(), NOW),
  );
  expect(intent.outcome).toBe('appended');
  const result = await harness.runJournal.append(
    laneRunResultEntry(harness.deps.newUlid(), RUN_ID, key, 'completed', 'review-failed' as LaneRunResultReasonCode, NOW, null),
  );
  expect(result.outcome).toBe('appended');
}

/** A run parked at round 2 by a failed code review, with the park's bounded findings recorded. */
async function parkedAtRoundTwo(overrides: Record<string, unknown> = {}): Promise<Harness> {
  const harness = await makeHarness(
    runRecord({
      round: 2,
      attemptIds: ATTEMPT_IDS,
      cursors: { 'first-pass': 0, fix: 0, review: null },
      parked: PARKED_AT_ROUND_TWO,
      parkCount: 1,
      ...overrides,
    }),
    [collectedAttempt()],
  );
  await appendReviewFailure(harness);
  await conduct(harness, 'parked');
  return harness;
}

async function admit(harness: Harness, attemptId: string): Promise<void> {
  await harness.executionJournal.saveCapacityReservation({
    id: harness.deps.newUlid(),
    attemptId,
    hostId: 'host-example-1',
    slotIndex: 0,
    held: true,
    seatTool: 'opencode',
    reservedAtIso: NOW,
    releasedAtIso: null,
  });
}

/** Escalate (tick 1) and prepare the escalation attempt (tick 2); answers the prepared attempt's id. */
async function escalateAndPrepare(harness: Harness): Promise<string> {
  expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });
  expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'prepare', result: 'completed', reasonCode: 'prepared' });
  const id = (await harness.runRepo.get(RUN_ID))?.attemptIds[3];
  if (typeof id !== 'string') {
    throw new Error('the escalation attempt must be listed on the run');
  }
  return id;
}

async function fixingEscalationConducts(harness: Harness) {
  return (await harness.runJournal.listForRun(RUN_ID)).filter(
    (entry) => entry.kind === 'conduct' && entry.state === 'fixing' && entry.mode === 'escalation-seat',
  );
}

async function resultsOf(harness: Harness, reasonCode: string) {
  return (await harness.runJournal.listForRun(RUN_ID)).filter(
    (entry) => entry.kind === 'result' && entry.reasonCode === reasonCode,
  );
}

describe('AdvanceLaneRunUseCase: the round-2 escalation attempt (R7b2a)', () => {
  it('escalates a round-2 park, prepares a fresh fix on the escalation seat with the park findings, and dispatches on that seat', async () => {
    const harness = await parkedAtRoundTwo();
    // The receipt carries no blocking finding, so the park's bounded findings are the handover.
    harness.setReceiptFindings([]);

    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });
    const escalated = await harness.runRepo.get(RUN_ID);
    expect(escalated?.parked).toBeNull();
    expect(escalated?.round).toBe(2);
    expect(escalated?.seatEscalation).toEqual({ seat: ESCALATION_SEAT, freshSession: true, findings: [PARK_FINDING] });
    expect(await fixingEscalationConducts(harness)).toHaveLength(1);

    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'prepare',
      key: stepKey('prepare', 2, 1, 4, null),
      result: 'completed',
      reasonCode: 'prepared',
    });
    expect(harness.fixRequests).toHaveLength(1);
    expect(harness.fixRequests[0]?.escalationSeatId).toBe(ESCALATION_SEAT);
    const brief = harness.briefRequests[0]?.proseMarkdown ?? '';
    expect(brief).toContain('[blocker] src/ex.ts:4 — the park finding the escalation seat must fix');
    expect(harness.fixRequests[0]?.numberedFixes).toEqual([
      '[blocker] src/ex.ts:4 — the park finding the escalation seat must fix',
    ]);
    const prepared = await harness.attemptRepo.findAttemptById(harness.fixRequests[0]?.fixAttemptId ?? '');
    expect(prepared).toMatchObject({
      kind: 'fix',
      sessionId: null,
      seatSelection: { role: 'fix', seatIndex: 1, seatId: ESCALATION_SEAT, model: 'fix-model-2' },
    });
    expect((await harness.runRepo.get(RUN_ID))?.seatEscalation).toEqual({
      seat: ESCALATION_SEAT,
      freshSession: true,
      findings: [PARK_FINDING],
    });

    await admit(harness, prepared?.id ?? '');
    expect(await advance(harness)).toMatchObject({
      outcome: 'acted',
      step: 'dispatch',
      result: 'completed',
      reasonCode: 'dispatch-started',
    });
    expect(harness.dispatchRequests).toHaveLength(1);
    expect(harness.dispatchRequests[0]?.attemptId).toBe(prepared?.id);
    expect(harness.dispatchRequests[0]?.seatOverride).toEqual({
      model: 'fix-model-2',
      reason: 'fix seat fx-2',
      setBy: 'conductor',
      expiresAtIso: new Date(Date.parse(LATER) + 2700 * 1000).toISOString(),
    });
    expect(prepared?.sessionId).toBeNull();
    const dispatched = await harness.runRepo.get(RUN_ID);
    expect(dispatched?.seatEscalation).toBeNull();
    expect(dispatched?.round).toBe(2);
    expect(dispatched?.cursors.fix).toBe(1);
  });

  it('hands over the receipt findings, not the park findings, when the receipt carries a blocking finding', async () => {
    const harness = await parkedAtRoundTwo();
    harness.setReceiptFindings([
      { findingId: 'finding-receipt-1', severity: 'major', summary: 'the receipt finding wins', filePath: 'src/ex.ts', line: 9 },
    ]);
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });
    // The receipt's findings need the changed paths to be in scope.
    (harness.deps.artifactPort as { readChangedPaths: unknown }).readChangedPaths = async () => ['src/ex.ts'];
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'prepare', reasonCode: 'prepared' });
    expect(harness.fixRequests[0]?.numberedFixes).toEqual(['[major] src/ex.ts:9 — the receipt finding wins']);
  });

  it('prepares cleanly with no park findings at all when the receipt has a blocking finding', async () => {
    const harness = await parkedAtRoundTwo({ parked: { ...PARKED_AT_ROUND_TWO, findings: undefined } });
    harness.setReceiptFindings([
      { findingId: 'finding-receipt-1', severity: 'blocker', summary: 'receipt only', filePath: 'src/ex.ts', line: 2 },
    ]);
    (harness.deps.artifactPort as { readChangedPaths: unknown }).readChangedPaths = async () => ['src/ex.ts'];
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });
    expect((await harness.runRepo.get(RUN_ID))?.seatEscalation).toEqual({ seat: ESCALATION_SEAT, freshSession: true, findings: [] });
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'prepare', reasonCode: 'prepared' });
    expect(harness.fixRequests[0]?.numberedFixes).toEqual(['[blocker] src/ex.ts:2 — receipt only']);
  });

  it('parks the resumable escalation-seat-unavailable, preparing nothing, when the recorded escalation seat is not the configured seat', async () => {
    const harness = await parkedAtRoundTwo();
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });
    const stored = (await harness.runRepo.get(RUN_ID)) as LaneRunRecord;
    // `fx-1` is a real fix seat of the plan: only the mismatch with the configured seat refuses it.
    const rewritten = await harness.runRepo.save(
      { ...stored, seatEscalation: { seat: 'fx-1', freshSession: true, findings: [PARK_FINDING] }, revision: stored.revision + 1 },
      { holderId: HOLDER, fence: 1, nowIso: LATER },
    );
    expect(rewritten.outcome).toBe('saved');

    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'escalation-seat-unavailable', qualifier: null });
    expect(harness.fixRequests).toHaveLength(0);
    expect(harness.briefRequests).toHaveLength(0);
  });

  it('keeps the escalation context across an escalation-seat-unavailable park: a resume prepares on the park findings with no receipt findings, and the owner is asked once', async () => {
    const harness = await parkedAtRoundTwo();
    const asked: string[] = [];
    const attention: string[] = [];
    Object.assign(harness.deps, {
      parkNotice: {
        recordParkAttention: async (request: { reason: string; key: string }) => { attention.push(`${request.reason}|${request.key}`); return { outcome: 'recorded', item: {}, revision: 1 }; },
        askParkQuestion: async (request: { reason: string; key: string }) => { asked.push(`${request.reason}|${request.key}`); return { outcome: 'recorded', question: { questionId: 'q-park' } }; },
        findParkQuestion: async () => ({ outcome: 'not-found' }),
      },
    });
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });
    harness.setReceiptFindings([]);

    // The escalation seat becomes unconfigured: the run parks, resumable.
    Object.assign(harness.deps, { escalationSeat: undefined });
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'escalation-seat-unavailable', qualifier: null });
    const parked = await harness.runRepo.get(RUN_ID);
    expect(parked?.seatEscalation).toMatchObject({ seat: ESCALATION_SEAT, findings: [PARK_FINDING] });
    // The adapter dedupes on the key, so the owner sees one question per distinct key.
    const escalationOnly = (entries: readonly string[]) => [...new Set(entries.filter((entry) => entry.startsWith('escalation-seat-unavailable|')))];
    expect(escalationOnly(asked)).toHaveLength(1);
    expect(escalationOnly(attention)).toHaveLength(1);

    // Still parked: another tick re-asks nothing new.
    expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'parked' });
    expect(escalationOnly(asked)).toHaveLength(1);

    const resume = new ResumeLaneRunUseCase({ runRepo: harness.runRepo, runJournal: harness.runJournal, newUlid: harness.deps.newUlid });
    expect(await resume.requestResume({ runId: RUN_ID, via: 'cli', entryId: '01JB0000000000000000000777', nowIso: LATER }))
      .toMatchObject({ outcome: 'resume-recorded', to: 'fixing' });
    expect(await resume.applyPendingResume({ runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, nowIso: LATER }))
      .toMatchObject({ outcome: 'resumed', to: 'fixing' });

    Object.assign(harness.deps, { escalationSeat: ESCALATION_SEAT });
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'prepare', reasonCode: 'prepared' });
    expect(harness.fixRequests).toHaveLength(1);
    expect(harness.fixRequests[0]?.numberedFixes).toEqual(['[blocker] src/ex.ts:4 — the park finding the escalation seat must fix']);
    expect(escalationOnly(asked)).toHaveLength(1);
  });

  it('refuses dispatch of escalated round when escalationSeat is unconfigured or mismatched', async () => {
    for (const seat of [undefined, null, '  ', 'fx-1', 'nope']) {
      const harness = await parkedAtRoundTwo();
      const attemptId = await escalateAndPrepare(harness);
      await admit(harness, attemptId);
      Object.assign(harness.deps, { escalationSeat: seat });

      expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'step-refused', qualifier: 'dispatch' });
      expect(harness.dispatchRequests).toHaveLength(0);
      const refused = await resultsOf(harness, 'dispatch-refused');
      expect(refused).toHaveLength(1);
      expect(refused[0]).toMatchObject({ outcome: 'refused', detail: 'seat-not-in-plan' });
      // A park never carries the escalation payload forward.
      const parked = await harness.runRepo.get(RUN_ID);
      expect(parked?.parked).toMatchObject({ reason: 'step-refused', qualifier: 'dispatch' });
      expect(parked?.seatEscalation).toBeNull();
    }
  });

  it('refuses dispatch when the recorded escalation seat is not the configured one', async () => {
    const harness = await parkedAtRoundTwo();
    const attemptId = await escalateAndPrepare(harness);
    await admit(harness, attemptId);
    const stored = await harness.runRepo.get(RUN_ID);
    expect(stored?.seatEscalation?.seat).toBe(ESCALATION_SEAT);
    const rewritten = await harness.runRepo.save(
      { ...stored as LaneRunRecord, seatEscalation: { seat: 'fx-1', freshSession: true, findings: [] }, revision: (stored?.revision ?? 0) + 1 },
      { holderId: HOLDER, fence: 1, nowIso: LATER },
    );
    expect(rewritten.outcome).toBe('saved');

    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'step-refused', qualifier: 'dispatch' });
    expect(harness.dispatchRequests).toHaveLength(0);
    expect((await resultsOf(harness, 'dispatch-refused'))[0]).toMatchObject({ detail: 'seat-not-in-plan' });
  });

  it('refuses dispatch when escalation attempt carries a prior sessionId', async () => {
    const harness = await parkedAtRoundTwo();
    const attemptId = await escalateAndPrepare(harness);
    const prepared = await harness.attemptRepo.findAttemptById(attemptId);
    expect(prepared?.sessionId).toBeNull();
    await harness.attemptRepo.saveAttempt({
      ...(prepared as AttemptRecord),
      sessionId: 'session-of-the-parked-attempt',
      revision: (prepared?.revision ?? 0) + 1,
    });
    await admit(harness, attemptId);

    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'step-refused', qualifier: 'dispatch' });
    expect(harness.dispatchRequests).toHaveLength(0);
    const refused = await resultsOf(harness, 'dispatch-refused');
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ outcome: 'refused', detail: 'seat-not-expressible' });
  });

  it('refuses the escalated prepare with prepare-fix-refused when escalationSeat is unconfigured or mismatched', async () => {
    for (const seat of [undefined, '  ', 'fx-1']) {
      const harness = await parkedAtRoundTwo({
        parked: null,
        parkCount: 1,
        seatEscalation: { seat: ESCALATION_SEAT, freshSession: true, findings: [PARK_FINDING] },
      });
      await harness.runJournal.append(
        laneRunConductEntry(harness.deps.newUlid(), RUN_ID, 'fixing', NOW, 'escalation-seat'),
      );
      Object.assign(harness.deps, { escalationSeat: seat });
      const ctx: AdvanceStepContext = { deps: harness.deps };
      const request: AdvanceLaneRunRequest = { runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, halted: false, nowIso: LATER };
      const decision = {
        kind: 'act' as const,
        step: 'prepare' as const,
        key: stepKey('prepare', 2, 1, 4, null),
        round: 2,
        seatIndex: 1,
        head12: null,
        retry: null,
      };
      const refuse = async (reasonCode: LaneRunResultReasonCode, detail: string | null = null) => {
        expect(await appendRunIntent(ctx, request, decision.key, null)).toBeNull();
        expect(await appendRunResult(ctx, request, decision.key, 'refused', reasonCode, detail)).toBeNull();
        return { outcome: 'acted' as const, step: decision.step, key: decision.key, result: 'refused' as const, reasonCode, detail };
      };
      const gathered = {
        facts: { state: 'fixing', seatEscalated: true },
        attemptRecords: [collectedAttempt()],
        latestAttempt: null,
      } as unknown as GatheredLaneRunFacts;
      const record = (await harness.runRepo.get(RUN_ID)) as LaneRunRecord;

      const result = await performFixPrepare(ctx, record, gathered, decision, request, refuse);
      expect(result).toMatchObject({ result: 'refused', reasonCode: 'prepare-refused', detail: 'prepare-fix-refused' });
      expect(harness.fixRequests).toHaveLength(0);
    }
  });
});

describe('AdvanceLaneRunUseCase: a failed escalation round is final (R7b2a)', () => {
  it('re-parks finally after failed escalation round and refuses second escalation (seat-failed)', async () => {
    const harness = await parkedAtRoundTwo();
    const attemptId = await escalateAndPrepare(harness);
    await admit(harness, attemptId);
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'dispatch', reasonCode: 'dispatch-started' });

    // The escalation attempt never ran: the run leaves `dispatching` for `seat-failed`.
    const dispatched = await harness.attemptRepo.findAttemptById(attemptId);
    await harness.attemptRepo.saveAttempt({
      ...(dispatched as AttemptRecord),
      state: 'cancelled',
      revision: (dispatched?.revision ?? 0) + 1,
      updatedAtIso: LATER,
    });
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'seat-failed' });
    // The failed escalation never pivots to another fix seat: the park is final.
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'fix-seats-exhausted', qualifier: null });
    expect(harness.fixRequests).toHaveLength(1);
    expect((await harness.runRepo.get(RUN_ID))?.seatEscalation).toBeNull();

    expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'parked' });
    expect(await fixingEscalationConducts(harness)).toHaveLength(1);
    expect(await resultsOf(harness, 'park-escalated')).toHaveLength(1);

    const reparked = (await harness.runRepo.get(RUN_ID)) as LaneRunRecord;
    const history = await harness.runJournal.listForRun(RUN_ID);
    expect(
      checkParkEscalation({
        record: reparked,
        state: 'parked',
        stopMode: null,
        expectedRevision: reparked.revision,
        history,
        escalationSeat: ESCALATION_SEAT,
        isProxy,
      }),
    ).toEqual({ ok: false, reason: 'already-escalated' });
    expect(
      decideSeatEscalation({ parked: reparked.parked, history, round: reparked.round, escalationSeat: ESCALATION_SEAT }, isProxy),
    ).toEqual({ kind: 'stay-parked', reason: 'already-escalated' });
  });

  it('re-parks finally after failed escalation round and refuses second escalation (review-failed)', async () => {
    const harness = await parkedAtRoundTwo();
    const attemptId = await escalateAndPrepare(harness);
    await admit(harness, attemptId);
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'dispatch', reasonCode: 'dispatch-started' });

    // The escalation attempt ran and was collected at a new head commit.
    const dispatched = (await harness.attemptRepo.findAttemptById(attemptId)) as AttemptRecord;
    const escalated = collectedAttempt();
    await harness.attemptRepo.saveAttempt({
      ...dispatched,
      state: 'collected',
      revision: (dispatched.revision ?? 0) + 1,
      updatedAtIso: LATER,
      completionReceipt: { ...(escalated.completionReceipt as NonNullable<AttemptRecord['completionReceipt']>), attemptId },
      artifacts: { ...(escalated.artifacts as NonNullable<AttemptRecord['artifacts']>), headCommit: COMMIT_B, commitsSinceBase: [COMMIT_B] },
    });

    // Its round-2 code review failed.
    const key = stepKey('code-review', 2, 0, null, HEAD12_B);
    expect(
      (await harness.runJournal.append(laneRunIntentEntry(harness.deps.newUlid(), RUN_ID, key, 'review-' + harness.deps.newUlid(), NOW))).outcome,
    ).toBe('appended');
    expect(
      (
        await harness.runJournal.append(
          laneRunResultEntry(harness.deps.newUlid(), RUN_ID, key, 'completed', 'review-failed' as LaneRunResultReasonCode, NOW, null),
        )
      ).outcome,
    ).toBe('appended');
    await conduct(harness, 'code-review');

    // The failed escalated round is final: no second escalation, no further fix.
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'blocker-after-round-2', qualifier: null });
    expect(harness.fixRequests).toHaveLength(1);
    expect((await harness.runRepo.get(RUN_ID))?.seatEscalation).toBeNull();

    expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'parked' });
    expect(await fixingEscalationConducts(harness)).toHaveLength(1);
    expect(await resultsOf(harness, 'park-escalated')).toHaveLength(1);
  });

  it('does not journal the once-per-run marker when the decision cannot be saved on the record', async () => {
    const harness = await parkedAtRoundTwo();
    // A secret-shaped seat cannot be saved on the record: the escalation is refused BEFORE its marker is journalled.
    Object.assign(harness.deps, { escalationSeat: 'ghp_' + 'a'.repeat(36) });
    expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'parked' });
    expect(await fixingEscalationConducts(harness)).toHaveLength(0);
    expect((await harness.runRepo.get(RUN_ID))?.parked?.reason).toBe('blocker-after-round-2');
  });
});

describe('LaneRun.create: seatEscalation (R7b2a)', () => {
  const ESCALATION = { seat: ESCALATION_SEAT, freshSession: true, findings: [PARK_FINDING] };

  function base(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return { ...BASE_RECORD, round: 2, attemptIds: ATTEMPT_IDS, ...overrides };
  }

  function sparse<T>(values: readonly T[], holeAt: number): T[] {
    const copy = [...values];
    delete copy[holeAt];
    return copy;
  }

  /** The typed refusal: `{ success: false, code: 'invalid' }`, never a throw, never an echo of the input. */
  function refusal(input: unknown, detector?: typeof isProxy): void {
    let result: ReturnType<typeof LaneRun.create> | undefined;
    expect(() => {
      result = LaneRun.create(input, detector);
    }).not.toThrow();
    expect(result?.success).toBe(false);
    if (result === undefined || result.success) {
      return;
    }
    expect(result.code).toBe('invalid');
    expect(result.error).toBeInstanceOf(Error);
  }

  function accepted(input: unknown, detector?: typeof isProxy): LaneRunRecord {
    const result = LaneRun.create(input, detector);
    expect(result.success).toBe(true);
    if (!result.success) {
      throw new Error('control must be accepted');
    }
    return result.value.toRecord();
  }

  it('stores the decision payload, leaves it absent when absent, and accepts null and an empty findings list', () => {
    expect(accepted(base({ seatEscalation: ESCALATION }), isProxy).seatEscalation).toEqual(ESCALATION);
    expect('seatEscalation' in accepted(base())).toBe(false);
    expect(accepted(base({ seatEscalation: null })).seatEscalation).toBeNull();
    expect(accepted(base({ seatEscalation: { ...ESCALATION, findings: [] } })).seatEscalation).toEqual({
      seat: ESCALATION_SEAT,
      freshSession: true,
      findings: [],
    });
    const atCap = Array.from({ length: PARK_FINDINGS_MAX_COUNT }, (_unused, index) => ({ ...PARK_FINDING, findingId: 'finding-' + String(index) }));
    expect(accepted(base({ seatEscalation: { ...ESCALATION, findings: atCap } })).seatEscalation?.findings).toHaveLength(PARK_FINDINGS_MAX_COUNT);
  });

  it('hands out a fresh copy: mutating the record read back never changes the stored one', () => {
    const created = LaneRun.create(base({ seatEscalation: ESCALATION }));
    if (!created.success) {
      throw new Error('control must be accepted');
    }
    const first = created.value.toRecord();
    (first.seatEscalation as { seat: string }).seat = 'tampered';
    (first.seatEscalation?.findings as unknown[]).length = 0;
    expect(created.value.toRecord().seatEscalation).toEqual(ESCALATION);
  });

  it('refuses null input and undefined input with the typed result, never a throw', () => {
    expect(accepted(base())).toBeDefined();
    refusal(null);
    refusal(undefined);
    refusal(null, isProxy);
    refusal(undefined, isProxy);
  });

  it('refuses a non-array where an array is declared (attemptIds, parked.findings, seatEscalation.findings)', () => {
    const arrayLike = { length: 1, 0: PARK_FINDING };
    for (const findings of [arrayLike, 'x', 7, {}, null, undefined, new Set([PARK_FINDING])]) {
      refusal(base({ seatEscalation: { ...ESCALATION, findings } }));
    }
    for (const findings of [arrayLike, 'x', 7, {}, new Set([PARK_FINDING])]) {
      refusal(base({ parked: { ...PARKED_AT_ROUND_TWO, findings }, parkCount: 1 }));
    }
    for (const attemptIds of [{ length: 3, 0: 'a', 1: 'b', 2: 'c' }, 'abc', 7, null, new Set(ATTEMPT_IDS)]) {
      refusal(base({ attemptIds }));
    }
    // The controls: the same payloads as real arrays are accepted.
    accepted(base({ seatEscalation: ESCALATION, parked: { ...PARKED_AT_ROUND_TWO }, parkCount: 1 }));
  });

  it('refuses an array hole in attemptIds, parked.findings and seatEscalation.findings', () => {
    refusal(base({ seatEscalation: { ...ESCALATION, findings: sparse([PARK_FINDING, PARK_FINDING], 0) } }));
    refusal(base({ seatEscalation: { ...ESCALATION, findings: sparse([PARK_FINDING, PARK_FINDING], 1) } }));
    refusal(base({ parked: { ...PARKED_AT_ROUND_TWO, findings: sparse([PARK_FINDING, PARK_FINDING], 0) }, parkCount: 1 }));
    refusal(base({ attemptIds: sparse(ATTEMPT_IDS, 1) }));
    // Holes refused with the detector injected too.
    refusal(base({ attemptIds: sparse(ATTEMPT_IDS, 2) }), isProxy);
    accepted(base({ attemptIds: ATTEMPT_IDS, seatEscalation: ESCALATION }), isProxy);
  });

  it('refuses a wrong primitive type: a number where a string is declared, and the reverse', () => {
    for (const seat of [7, true, null, undefined, '', '   ', 'x'.repeat(300)]) {
      refusal(base({ seatEscalation: { ...ESCALATION, seat } }));
    }
    for (const freshSession of ['true', 1, false, null, undefined]) {
      refusal(base({ seatEscalation: { ...ESCALATION, freshSession } }));
    }
    for (const finding of [
      { ...PARK_FINDING, line: '4' },
      { ...PARK_FINDING, summary: 7 },
      { ...PARK_FINDING, findingId: 7 },
      { ...PARK_FINDING, severity: 'fatal' },
      { ...PARK_FINDING, filePath: 7 },
      { ...PARK_FINDING, extra: 1 },
      { findingId: PARK_FINDING.findingId },
      null,
      'finding',
    ]) {
      refusal(base({ seatEscalation: { ...ESCALATION, findings: [finding] } }));
    }
    refusal(base({ runId: 7 }));
    refusal(base({ round: '2' }));
    refusal(base({ attemptIds: [7, 8, 9] }));
    refusal(base({ seatEscalation: 'fx-2' }));
    refusal(base({ seatEscalation: [] }));
    refusal(base({ seatEscalation: 7 }));
    refusal(base({ seatEscalation: { seat: ESCALATION_SEAT, freshSession: true } }));
    refusal(base({ seatEscalation: { ...ESCALATION, unexpected: true } }));
    accepted(base({ seatEscalation: ESCALATION }));
  });

  it('refuses a secret-shaped seat and a secret-shaped finding summary without echoing them', () => {
    const secret = 'ghp_' + 'a'.repeat(36);
    for (const seatEscalation of [
      { ...ESCALATION, seat: secret },
      { ...ESCALATION, findings: [{ ...PARK_FINDING, summary: secret }] },
    ]) {
      const result = LaneRun.create(base({ seatEscalation }));
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.code).toBe('invalid');
        expect(result.error.message).not.toContain(secret);
      }
    }
  });

  it('refuses a throwing getter without ever running it, at every level of seatEscalation', () => {
    let reads = 0;
    const throwing = (): never => {
      reads += 1;
      throw new Error('getter ran');
    };
    const wholeValue: Record<string, unknown> = base();
    Object.defineProperty(wholeValue, 'seatEscalation', { enumerable: true, configurable: true, get: throwing });
    const seatGetter: Record<string, unknown> = { freshSession: true, findings: [PARK_FINDING] };
    Object.defineProperty(seatGetter, 'seat', { enumerable: true, configurable: true, get: throwing });
    const findingsGetter: Record<string, unknown> = { seat: ESCALATION_SEAT, freshSession: true };
    Object.defineProperty(findingsGetter, 'findings', { enumerable: true, configurable: true, get: throwing });
    const entryGetter = { ...PARK_FINDING };
    Object.defineProperty(entryGetter, 'summary', { enumerable: true, configurable: true, get: throwing });
    const indexGetter: unknown[] = [];
    Object.defineProperty(indexGetter, '0', { enumerable: true, configurable: true, get: throwing });
    const parkedFindingGetter = { ...PARK_FINDING };
    Object.defineProperty(parkedFindingGetter, 'line', { enumerable: true, configurable: true, get: throwing });

    refusal(wholeValue);
    refusal(base({ seatEscalation: seatGetter }));
    refusal(base({ seatEscalation: findingsGetter }));
    refusal(base({ seatEscalation: { ...ESCALATION, findings: [entryGetter] } }));
    refusal(base({ seatEscalation: { ...ESCALATION, findings: indexGetter } }));
    refusal(base({ parked: { ...PARKED_AT_ROUND_TWO, findings: [parkedFindingGetter] }, parkCount: 1 }));
    refusal(base({ attemptIds: indexGetter }));
    expect(reads).toBe(0);
    accepted(base({ seatEscalation: ESCALATION }));
  });

  it('refuses a Proxy without invoking any trap when the detector is injected', () => {
    const record = observedTarget(base({ seatEscalation: ESCALATION }));
    refusal(record.proxy, isProxy);
    const nested = observedTarget({ ...ESCALATION });
    refusal(base({ seatEscalation: nested.proxy }), isProxy);
    const nestedFindings = observedTarget([PARK_FINDING]);
    refusal(base({ seatEscalation: { ...ESCALATION, findings: nestedFindings.proxy } }), isProxy);
    const nestedFinding = observedTarget({ ...PARK_FINDING });
    refusal(base({ seatEscalation: { ...ESCALATION, findings: [nestedFinding.proxy] } }), isProxy);
    const parkedFindings = observedTarget([PARK_FINDING]);
    refusal(base({ parked: { ...PARKED_AT_ROUND_TWO, findings: parkedFindings.proxy }, parkCount: 1 }), isProxy);
    const attemptIds = observedTarget([...ATTEMPT_IDS]);
    refusal(base({ attemptIds: attemptIds.proxy }), isProxy);
    for (const watched of [record, nested, nestedFindings, nestedFinding, parkedFindings, attemptIds]) {
      expect(watched.traps).toEqual([]);
    }
    accepted(base({ seatEscalation: ESCALATION }), isProxy);
  });

  it('still returns the typed refusal, not a throw, for a Proxy with throwing traps and no detector', () => {
    const hostile = new Proxy({ ...ESCALATION }, {
      ownKeys() {
        throw new Error('trap ran');
      },
      getOwnPropertyDescriptor() {
        throw new Error('trap ran');
      },
      getPrototypeOf() {
        throw new Error('trap ran');
      },
    });
    refusal(base({ seatEscalation: hostile }));
    refusal(new Proxy(base(), { getPrototypeOf() { throw new Error('trap ran'); } }));
  });

  it('refuses a lying or enormous array length from the length alone', () => {
    const started = Date.now();
    for (const findings of [new Array(2 ** 32 - 1), new Array(2 ** 30), { length: Number.MAX_SAFE_INTEGER }, { length: 2 ** 31, 0: PARK_FINDING }]) {
      refusal(base({ seatEscalation: { ...ESCALATION, findings } }));
      refusal(base({ parked: { ...PARKED_AT_ROUND_TWO, findings }, parkCount: 1 }));
    }
    for (const attemptIds of [new Array(2 ** 32 - 1), new Array(2 ** 30), { length: Number.MAX_SAFE_INTEGER }]) {
      refusal(base({ attemptIds }));
    }
    // O(1) per refusal: nothing here walks an index range.
    expect(Date.now() - started).toBeLessThan(5000);
    accepted(base({ seatEscalation: ESCALATION }));
  });

  it('refuses prototype-polluting keys (__proto__, constructor, prototype) without polluting anything', () => {
    const polluted = JSON.parse(
      '{"seat":"fx-2","freshSession":true,"findings":[],"__proto__":{"polluted":"yes"}}',
    ) as unknown;
    refusal(base({ seatEscalation: polluted }));
    refusal(base({ seatEscalation: { ...ESCALATION, constructor: { prototype: {} } } }));
    refusal(base({ seatEscalation: { ...ESCALATION, prototype: {} } }));
    const pollutedFinding = JSON.parse(
      '{"findingId":"f-1","severity":"blocker","summary":"s","filePath":null,"line":null,"__proto__":{"polluted":"yes"}}',
    ) as unknown;
    refusal(base({ seatEscalation: { ...ESCALATION, findings: [pollutedFinding] } }));
    refusal(base({ seatEscalation: { ...ESCALATION, findings: [{ ...PARK_FINDING, constructor: 1 }] } }));
    refusal(base({ parked: { ...PARKED_AT_ROUND_TWO, findings: [pollutedFinding] }, parkCount: 1 }));
    refusal(JSON.parse('{"__proto__":{"polluted":"yes"},"version":1}') as unknown);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    accepted(base({ seatEscalation: ESCALATION }));
  });

  it('bounds the cost: one more finding than PARK_FINDINGS_MAX_COUNT, or a very wide object, is refused', () => {
    const overCap = Array.from({ length: PARK_FINDINGS_MAX_COUNT + 1 }, (_unused, index) => ({ ...PARK_FINDING, findingId: 'finding-' + String(index) }));
    refusal(base({ seatEscalation: { ...ESCALATION, findings: overCap } }));
    const wide: Record<string, unknown> = { ...ESCALATION };
    for (let index = 0; index < 100_000; index += 1) {
      wide['key' + String(index)] = index;
    }
    const started = Date.now();
    refusal(base({ seatEscalation: wide }));
    refusal(base({ seatEscalation: { ...ESCALATION, findings: [wide] } }));
    expect(Date.now() - started).toBeLessThan(5000);
    accepted(base({ seatEscalation: ESCALATION }));
  });
});

/** A transparent Proxy that records which traps the engine looked up on its handler. */
function observedTarget<T extends object>(target: T): { readonly proxy: T; readonly traps: string[] } {
  const traps: string[] = [];
  const handler = new Proxy({}, {
    get(_handler, trap) {
      traps.push(String(trap));
      return undefined;
    },
  });
  return { proxy: new Proxy(target, handler), traps };
}
