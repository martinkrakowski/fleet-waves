/** A re-review receipt that leaves a prior finding without an
 * explicit resolved verdict records its follow-up dispositions before the
 * receipt is downgraded to `review-unknown` / `prior-verdict-missing`.
 *
 * A follow-up finding (a `major` outside every prior finding's file and every
 * fix-diff file) that is never recorded stays open in the assessment, so the
 * head is blocked by a finding the reviewer already answered. The disposition
 * is therefore recorded first, and a refused or failed recording fails closed
 * to `review-failed` instead of downgrading the receipt.
 *
 * Every store is in-memory; no runner, no subprocess, no network.
 */

import { describe, expect, it } from 'vitest';

import type { AttemptRecord, CollectedAttemptArtifacts, WorkOrderRecord } from '../../../domain/execution-records.js';
import { LaneRun } from '../../../domain/entities/LaneRun.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { buildLaneRunStepKey } from '../../../domain/lane-run-keys.js';
import { laneRunConductEntry, laneRunIntentEntry } from '../../../domain/lane-run-step-facts.js';
import type { LaneRunStateValue } from '../../../domain/value-objects/LaneRunState.vo.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { sha256HexDigest } from '../../../infrastructure/adapters/AttemptArtifactAdapter.adapter.js';
import { AdvanceLaneRunUseCase } from '../AdvanceLaneRunUseCase.use-case.js';
import type { AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';
import type {
  FindReviewReceiptRequest,
  FindReviewReceiptResult,
  RecordOutOfScopeRequest,
  RecordOutOfScopeResult,
  ReviewRequest,
  ReviewRequestFinding,
  ReviewRequestResult,
  ReviewReceiptSummary,
} from '../../ports/out/ReviewRequestPort.out-port.js';

const RUN_ID = 'run-01JC0000000000000000000000';
const WORK_ORDER_ID = 'wo-orphan-1';
const PRIOR_ATTEMPT_ID = 'attempt-orphan-1';
const FIX_ATTEMPT_ID = 'attempt-orphan-2';
const NOW = '2026-12-21T10:00:00.000Z';
const LATER = '2026-12-21T10:01:00.000Z';
const LEASE_UNTIL = '2026-12-21T10:05:00.000Z';
const HOLDER = 'driver';
const COMMIT_A = 'a'.repeat(40);
const COMMIT_B = 'b'.repeat(40);
const HEAD12_B = 'b'.repeat(12);
const WORKTREE = '/tmp/opencode/wo-orphan-1/wt-orphan-1';
/** The tracked files of the reviewed head: the prior file, the fix file and one untouched file. */
const TRACKED_UNIVERSE: readonly string[] = ['src/a.ts', 'src/fix.ts', 'src/other.ts'];
const PROSE = '# brief\n';
const DEFAULT_MANIFEST_JSON = JSON.stringify({ acceptanceChecks: ['check-1'] });
const digestFor = (json: string): string => sha256HexDigest(PROSE + '\n' + json);
const SHA = digestFor(DEFAULT_MANIFEST_JSON);

const BASE_RECORD = {
  version: 1,
  runId: RUN_ID,
  workOrderId: WORK_ORDER_ID,
  tier: 2,
  seatPlanRef: 'a'.repeat(64),
  cursors: { 'first-pass': 0, fix: null, review: null },
  round: 1,
  attemptIds: [PRIOR_ATTEMPT_ID, FIX_ATTEMPT_ID],
  prNumber: null,
  parked: null,
  parkCount: 0,
  lease: null,
  revision: 1,
  runPolicyRevision: 'policy-orphan-1',
};

const REVIEW_SEAT_PLAN = {
  version: 1 as const,
  'first-pass': [{ id: 'fp-1', model: 'model-example-1', tool: 'opencode' }],
  fix: [{ id: 'fx-1', model: 'model-example-1', tool: 'opencode' }],
  review: [
    { id: 'rev-1', model: 'review-model-1', tool: 'opencode' },
    { id: 'rev-2', model: 'review-model-2', tool: 'opencode' },
  ],
};

const WORK_ORDER: WorkOrderRecord = {
  id: WORK_ORDER_ID,
  projectId: 'project-orphan-1',
  taskId: 'task-orphan-1',
  laneId: 'lane-orphan-1',
  repository: 'example/repo',
  baseCommit: COMMIT_A,
  ownedPaths: [],
  policyRevision: 'policy-orphan-1',
  prerequisiteWorkOrderIds: [],
  state: 'reviewing',
  revision: 1,
  createdAtIso: NOW,
  updatedAtIso: NOW,
};

/** The recorded host of a conducted attempt (KF-10/Q2a-2 invariant). */
const CONDUCTED_RUNNER = {
  kind: 'opencode' as const,
  remotePort: 4166,
  host: 'lane-alias-example',
  hostName: 'lane-host-example',
  agent: null,
  model: null,
  variant: null,
};

/** The round-0 attempt whose code-review failed; its head is the fix diff's base. */
function initialAttempt(): AttemptRecord {
  const artifacts: CollectedAttemptArtifacts = {
    headCommit: COMMIT_A,
    commitsSinceBase: [COMMIT_A],
    collectedArtifactPaths: [],
    notes: 'present',
  };
  return {
    id: PRIOR_ATTEMPT_ID,
    workOrderId: WORK_ORDER_ID,
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: WORKTREE,
    baseCommit: 'd'.repeat(40),
    state: 'collected',
    outcome: null,
    briefDigest: SHA,
    briefPackagePath: '.lane/brief-package',
    sessionId: null,
    completionReceipt: {
      attemptId: PRIOR_ATTEMPT_ID,
      sessionId: 'session-orphan-1',
      endedAtIso: LATER,
      authoritative: true,
      exitStatus: 0,
      stoppedByRequest: false,
    },
    artifacts,
    runner: CONDUCTED_RUNNER,
    seatPlan: REVIEW_SEAT_PLAN,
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

/** The fix attempt at the reviewed head; it is the run's latest attempt. */
function fixAttempt(): AttemptRecord {
  const artifacts: CollectedAttemptArtifacts = {
    headCommit: COMMIT_B,
    commitsSinceBase: [COMMIT_B],
    collectedArtifactPaths: [],
    notes: 'present',
  };
  return {
    ...initialAttempt(),
    id: FIX_ATTEMPT_ID,
    kind: 'fix',
    fixNumber: 1,
    priorAttemptId: PRIOR_ATTEMPT_ID,
    baseCommit: COMMIT_A,
    artifacts,
    completionReceipt: {
      attemptId: FIX_ATTEMPT_ID,
      sessionId: 'session-orphan-2',
      endedAtIso: LATER,
      authoritative: true,
      exitStatus: 0,
      stoppedByRequest: false,
    },
  };
}

/** The previous round's open finding: the re-review must resolve it by id. */
const PRIOR_FINDINGS: readonly ReviewRequestFinding[] = [
  { findingId: 'rcpt-prior:f-1', severity: 'major', summary: 'old defect in the parser', filePath: 'src/a.ts', line: 3 },
];

/** A major in a tracked file outside the prior files and the fix-diff files: a follow-up. */
const FOLLOW_UP: ReviewRequestFinding = {
  findingId: 'rcpt-1:f-1',
  severity: 'major',
  summary: 'unrelated gap in the helper',
  filePath: 'src/other.ts',
  line: 4,
};

/** A blocker: always in scope, so it blocks the receipt. */
const BLOCKING: ReviewRequestFinding = {
  findingId: 'rcpt-1:f-2',
  severity: 'blocker',
  summary: 'deletes the stored records',
  filePath: 'src/other.ts',
  line: 9,
};

/** A minor note: it never blocks and it is never a follow-up. */
const MINOR: ReviewRequestFinding = {
  findingId: 'rcpt-1:n-1',
  severity: 'minor',
  summary: 'a style note',
  filePath: 'src/other.ts',
  line: 11,
};

/** The explicit resolved verdict of the previous round's finding. */
const RESOLVED: ReviewRequestFinding = {
  findingId: 'rcpt-1:r-1',
  severity: 'nit',
  summary: '[resolved] rcpt-prior:f-1 fixed',
  filePath: 'src/a.ts',
  line: 3,
};

function receiptFor(
  request: ReviewRequest,
  verdict: 'passed' | 'failed',
  findings: readonly ReviewRequestFinding[],
): ReviewReceiptSummary {
  return {
    receiptId: 'rcpt-' + request.requestId,
    requestId: request.requestId,
    kind: request.kind,
    reviewerModel: request.reviewerModel,
    candidateHeadSha: request.candidateHeadSha,
    verdict,
    findings,
  };
}

/** A run record via the domain entity. */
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
    const id = '01JC00000000000000000000' + String(next).padStart(2, '0');
    next += 1;
    return id;
  };
}

/** The code-review key of the round-1 review of the fix head. */
function reviewKey(round: number, head12: string): string {
  const built = buildLaneRunStepKey({
    runId: RUN_ID,
    round,
    step: 'code-review',
    seatIndex: 1,
    attemptOrdinal: null,
    head12,
    retry: null,
  });
  expect(built.ok).toBe(true);
  if (!built.ok) {
    throw new Error('fixture must build a review key');
  }
  return built.key;
}

interface Harness {
  readonly runJournal: LaneRunJournalAdapter;
  readonly deps: AdvanceLaneRunDependencies;
  /** The out-of-scope dispositions the review recorded, in call order. */
  readonly recorded: RecordOutOfScopeRequest[];
  setReviewAnswer(answer: (request: ReviewRequest) => Promise<ReviewRequestResult>): void;
  setFindReceiptAnswer(answer: (request: FindReviewReceiptRequest) => Promise<FindReviewReceiptResult>): void;
}

async function makeHarness(
  options: { readonly recordAnswer?: RecordOutOfScopeResult | 'throw' } = {},
): Promise<Harness> {
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attemptRepo = new AttemptRepositoryAdapter();
  const executionJournal = new ExecutionJournalAdapter();
  const recorded: RecordOutOfScopeRequest[] = [];
  let reviewAnswer: (request: ReviewRequest) => Promise<ReviewRequestResult> = async (request) => ({
    outcome: 'receipt',
    receipt: receiptFor(request, 'failed', []),
  });
  let findReceiptAnswer: (request: FindReviewReceiptRequest) => Promise<FindReviewReceiptResult> = async () => ({
    outcome: 'not-found',
  });
  const recordAnswer: RecordOutOfScopeResult | 'throw' = options.recordAnswer ?? { outcome: 'recorded' };

  const record = runRecord();
  const created = await runRepo.create(record);
  expect(created.outcome).toBe('saved');
  const leased = await runRepo.acquireLease(record.runId, {
    holderId: HOLDER,
    observedFence: 0,
    leaseUntilIso: LEASE_UNTIL,
    nowIso: NOW,
  });
  expect(leased.outcome).toBe('saved');
  for (const attempt of [initialAttempt(), fixAttempt()]) {
    await attemptRepo.saveAttempt(attempt);
  }

  const deps: AdvanceLaneRunDependencies = {
    runRepo,
    runJournal,
    attemptRepo,
    executionJournal,
    artifactPort: {
      readTrackedPaths: async () => TRACKED_UNIVERSE,
      readBriefManifest: async () => DEFAULT_MANIFEST_JSON,
      readBriefFile: async () => PROSE,
      verifyArtifactManifest: async () => ({ outcome: 'sealed' }) as never,
      // The fix diff of the round-0 head; the lane's changed set at the
      // reviewed head is the same pair, so `src/other.ts` is untouched.
      readChangedPaths: async () => ['src/a.ts', 'src/fix.ts'],
    },
    reconcileAttempt: {
      reconcileAttempt: async () => ({
        outcome: 'active',
        attempt: fixAttempt(),
        status: {
          runnerReachable: 'reachable',
          workspacePreparation: 'prepared',
          workerCommand: 'active',
          completionReceipt: null,
          artifactsCollected: false,
        },
      }),
    },
    admission: { admit: async () => ({ outcome: 'admitted' }) },
    newUlid: makeUlidMinter(),
    computeDigest: sha256HexDigest,
    sameModelFamily: (left: string, right: string) => left === right,
    reviewRequest: {
      requestReview: async (request) => reviewAnswer(request),
      findReviewReceipt: async (request) => findReceiptAnswer(request),
      // The previous round's failed code-review receipt at the fix diff's base.
      findLatestReceiptOfKind: async (request) =>
        request.attemptId === PRIOR_ATTEMPT_ID &&
        request.candidateHeadSha === COMMIT_A &&
        request.kind === 'code-review'
          ? {
              outcome: 'found' as const,
              receipt: {
                receiptId: 'rcpt-prior',
                requestId: 'review-prior',
                kind: 'code-review' as const,
                reviewerModel: 'review-model-1',
                candidateHeadSha: COMMIT_A,
                verdict: 'failed' as const,
                findings: PRIOR_FINDINGS,
              },
            }
          : { outcome: 'not-found' as const },
      recordOutOfScope: async (request: RecordOutOfScopeRequest): Promise<RecordOutOfScopeResult> => {
        recorded.push(request);
        if (recordAnswer === 'throw') {
          throw new Error('recording exploded');
        }
        return recordAnswer;
      },
    },
    reviewAssessment: { openReviewAssessment: async () => ({ outcome: 'open' }) },
    workOrderRepo: { findWorkOrderById: async () => WORK_ORDER },
  };

  return {
    runJournal,
    deps,
    recorded,
    setReviewAnswer: (answer) => {
      reviewAnswer = answer;
    },
    setFindReceiptAnswer: (answer) => {
      findReceiptAnswer = answer;
    },
  };
}

/** The run enters the code-review state; the next advance performs the review. */
async function conduct(harness: Harness, state: LaneRunStateValue, nowIso: string): Promise<void> {
  const entry = laneRunConductEntry(harness.deps.newUlid(), RUN_ID, state, nowIso);
  const appended = await harness.runJournal.append(entry);
  expect(appended.outcome).toBe('appended');
}

async function advance(harness: Harness) {
  const useCase = new AdvanceLaneRunUseCase(harness.deps);
  return useCase.advanceLaneRun({
    runId: RUN_ID,
    lease: { holderId: HOLDER, fence: 1 },
    halted: false,
    nowIso: LATER,
  });
}

/** A harness whose next review answers with the given findings. */
async function harnessAnswering(findings: readonly ReviewRequestFinding[]): Promise<Harness> {
  const harness = await makeHarness();
  harness.setReviewAnswer(async (request) => ({
    outcome: 'receipt',
    receipt: receiptFor(request, 'failed', findings),
  }));
  await conduct(harness, 'code-review', NOW);
  return harness;
}

/** A harness whose review intent is journalled without a result: the next advance reconciles it. */
async function crashedHarness(findings: readonly ReviewRequestFinding[]): Promise<Harness> {
  const harness = await makeHarness();
  const key = reviewKey(1, HEAD12_B);
  const intent = laneRunIntentEntry(harness.deps.newUlid(), RUN_ID, key, 'review-minted-orphan-1', NOW);
  const appended = await harness.runJournal.append(intent);
  expect(appended.outcome).toBe('appended');
  harness.setFindReceiptAnswer(async (request) => ({
    outcome: 'found',
    receipt: {
      receiptId: 'rcpt-orphan-1',
      requestId: request.requestId,
      kind: 'code-review',
      reviewerModel: 'review-model-2',
      candidateHeadSha: COMMIT_B,
      verdict: 'failed',
      findings,
    },
  }));
  await conduct(harness, 'code-review', NOW);
  return harness;
}

describe('a re-review receipt records its follow-up dispositions before it is downgraded', () => {
  it('an unresolved prior with a follow-up major records the follow-up, then downgrades the receipt', async () => {
    const harness = await harnessAnswering([FOLLOW_UP]);
    const result = await advance(harness);
    expect(result).toEqual({
      outcome: 'acted',
      step: 'code-review',
      key: reviewKey(1, HEAD12_B),
      result: 'completed',
      reasonCode: 'review-unknown',
      detail: 'prior-verdict-missing',
    });
    // The follow-up disposition is recorded before the receipt is downgraded,
    // so the finding never stays open in the assessment.
    expect(harness.recorded).toEqual([
      { attemptId: FIX_ATTEMPT_ID, candidateHeadSha: COMMIT_B, findingIds: ['rcpt-1:f-1'], basis: 'follow-up' },
    ]);
  });

  it('a refused follow-up recording fails closed to review-failed', async () => {
    const harness = await makeHarness({ recordAnswer: { outcome: 'refused' } });
    harness.setReviewAnswer(async (request) => ({
      outcome: 'receipt',
      receipt: receiptFor(request, 'failed', [FOLLOW_UP]),
    }));
    await conduct(harness, 'code-review', NOW);
    const result = await advance(harness);
    expect(result).toMatchObject({ outcome: 'acted', step: 'code-review', reasonCode: 'review-failed' });
    expect(result).not.toMatchObject({ detail: 'prior-verdict-missing' });
    expect(harness.recorded).toHaveLength(1);
  });

  it('a throwing follow-up recording fails closed to review-failed', async () => {
    const harness = await makeHarness({ recordAnswer: 'throw' });
    harness.setReviewAnswer(async (request) => ({
      outcome: 'receipt',
      receipt: receiptFor(request, 'failed', [FOLLOW_UP]),
    }));
    await conduct(harness, 'code-review', NOW);
    const result = await advance(harness);
    expect(result).toMatchObject({ outcome: 'acted', step: 'code-review', reasonCode: 'review-failed' });
    expect(result).not.toMatchObject({ detail: 'prior-verdict-missing' });
    expect(harness.recorded).toHaveLength(1);
  });

  it('a blocking finding with an unresolved prior fails the receipt and records no disposition', async () => {
    const harness = await harnessAnswering([FOLLOW_UP, BLOCKING]);
    const result = await advance(harness);
    expect(result).toMatchObject({ outcome: 'acted', step: 'code-review', reasonCode: 'review-failed' });
    expect(harness.recorded).toHaveLength(0);
  });

  it('an unresolved prior without any follow-up downgrades the receipt and records no disposition', async () => {
    const harness = await harnessAnswering([MINOR]);
    const result = await advance(harness);
    expect(result).toEqual({
      outcome: 'acted',
      step: 'code-review',
      key: reviewKey(1, HEAD12_B),
      result: 'completed',
      reasonCode: 'review-unknown',
      detail: 'prior-verdict-missing',
    });
    expect(harness.recorded).toHaveLength(0);
  });

  it('a resolved prior with a follow-up major still records the follow-up and passes', async () => {
    const harness = await harnessAnswering([RESOLVED, FOLLOW_UP]);
    const result = await advance(harness);
    expect(result).toEqual({
      outcome: 'acted',
      step: 'code-review',
      key: reviewKey(1, HEAD12_B),
      result: 'completed',
      reasonCode: 'review-passed',
      detail: 'follow-up-findings',
    });
    expect(harness.recorded).toEqual([
      { attemptId: FIX_ATTEMPT_ID, candidateHeadSha: COMMIT_B, findingIds: ['rcpt-1:f-1'], basis: 'follow-up' },
    ]);
  });

  it('the reconciled receipt of a crashed review records the follow-up before it is downgraded', async () => {
    const harness = await crashedHarness([FOLLOW_UP]);
    const result = await advance(harness);
    expect(result).toMatchObject({
      outcome: 'acted',
      step: 'code-review',
      result: 'reconciled',
      reasonCode: 'review-unknown',
      detail: 'prior-verdict-missing',
    });
    expect(harness.recorded).toEqual([
      { attemptId: FIX_ATTEMPT_ID, candidateHeadSha: COMMIT_B, findingIds: ['rcpt-1:f-1'], basis: 'follow-up' },
    ]);
  });
});
