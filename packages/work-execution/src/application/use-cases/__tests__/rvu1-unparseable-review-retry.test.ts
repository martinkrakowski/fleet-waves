/**
 * RVU1: an unparseable pre-merge verdict is re-requested once in a fresh review
 * session before it parks, a park for an unreadable review carries a question id
 * through the real park-notice adapter, and resuming it re-requests the review.
 */

import { types } from 'node:util';
import { describe, expect, it } from 'vitest';
import { snapshotPlainData } from '@fleet/shared';

import type { AttemptRecord, CollectedAttemptArtifacts, WorkOrderRecord } from '../../../domain/execution-records.js';
import { LaneRun } from '../../../domain/entities/LaneRun.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { decideConductorReviewOutcome, nextLaneRunAction } from '../../../domain/lane-run-decider.js';
import type { LaneRunDecision, LaneRunFacts } from '../../../domain/lane-run-decider.js';
import { ResumeLaneRunUseCase } from '../ResumeLaneRunUseCase.use-case.js';
import { performPark } from '../advance-lane-run/step-context.js';
import { laneRunConductEntry, laneRunIntentEntry, laneRunResultEntry } from '../../../domain/lane-run-step-facts.js';
import type { AcceptanceReceiptsResult } from '../../ports/out/AcceptanceAssessmentPort.out-port.js';
import type {
  ConductorForgeGrantRequest,
  ConductorForgeGrantResult,
} from '../../ports/out/ConductorForgeGrantPort.out-port.js';
import type {
  ExecuteAuthorizedForgeActionRequest,
  ExecuteAuthorizedForgeActionResult,
} from '../../ports/in/ExecuteAuthorizedForgeActionPort.in-port.js';
import type { FindLatestReceiptOfKindResult } from '../../ports/out/ReviewRequestPort.out-port.js';
import { LaneRunParkNoticeAdapter } from '../../../infrastructure/adapters/LaneRunParkNoticeAdapter.adapter.js';
import { LaneRunRepositoryAdapter, parseLaneRunStateRecord } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { AdvanceLaneRunUseCase } from '../AdvanceLaneRunUseCase.use-case.js';
import type { AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';
import type { PremergeMode } from '../../../domain/lane-run-transitions.js';
import { simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';
import type { ReviewRequest } from '../../ports/out/ReviewRequestPort.out-port.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-10-27T10:00:00.000Z';
const LATER = '2026-10-27T10:01:00.000Z';
const LEASE_UNTIL = '2026-10-27T10:05:00.000Z';
const HOLDER = 'driver';
const COMMIT = 'a'.repeat(40);
const HEAD12 = 'a'.repeat(12);
const WORKTREE = '/tmp/opencode/wo-example-1/wt-example-1';
const PROJECT_ID = 'project-example';
const WORK_ORDER_ID = 'wo-example-1';
const DECISION_REVISION = 'policy:conductor@0123456789ab';
const RECEIPT_ID = 'rcp-example-1';
const BRANCH = 'fleet/run-01JB0000000000000000000000';

const BASE_RECORD = {
  version: 1,
  runId: RUN_ID,
  workOrderId: WORK_ORDER_ID,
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
  branchName: BRANCH,
};

const SEAT_PLAN = {
  version: 1 as const,
  'first-pass': [
    { id: 'fp-1', model: 'model-example-1', tool: 'opencode' },
    { id: 'fp-2', model: 'model-example-2', tool: 'opencode' },
  ],
  fix: [{ id: 'fx-1', model: 'model-example-1', tool: 'opencode' }],
  review: [],
};

const SEAT_SELECTION = {
  role: 'first-pass' as const,
  seatIndex: 0,
  seatId: 'fp-1',
  model: 'model-example-1',
  tool: 'opencode',
  variant: null,
  agent: null,
};

const COLLECTED_ARTIFACTS: CollectedAttemptArtifacts = {
  headCommit: COMMIT,
  commitsSinceBase: [COMMIT],
  collectedArtifactPaths: [],
  notes: 'present',
};

function makeWorkOrder(overrides: Partial<WorkOrderRecord> = {}): WorkOrderRecord {
  return {
    id: WORK_ORDER_ID,
    projectId: PROJECT_ID,
    taskId: 'task-example-1',
    laneId: 'lane-example',
    repository: 'repo-example',
    baseCommit: COMMIT,
    ownedPaths: ['src/example.ts'],
    policyRevision: 'policy-example-1',
    prerequisiteWorkOrderIds: [],
    state: 'ready-to-merge',
    revision: 1,
    createdAtIso: NOW,
    updatedAtIso: NOW,
    risk: 'standard',
    ...overrides,
  };
}

function attemptFixture(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: 'attempt-example-1',
    workOrderId: WORK_ORDER_ID,
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: WORKTREE,
    baseCommit: COMMIT,
    state: 'collected',
    outcome: null,
    briefDigest: null,
    briefPackagePath: null,
    sessionId: null,
    completionReceipt: null,
    artifacts: COLLECTED_ARTIFACTS,
    runner: {
      kind: 'opencode',
      remotePort: 4166,
      host: 'lane-alias-example',
      hostName: 'lane-host-example',
      agent: null,
      model: null,
      variant: null,
    },
    seatPlan: SEAT_PLAN,
    seatSelection: SEAT_SELECTION,
    stopReason: 'none',
    createdAtIso: NOW,
    updatedAtIso: NOW,
    ...overrides,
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

function acceptKey(): string {
  return `${RUN_ID}/r0/accept/0@${HEAD12}`;
}

interface Harness {
  readonly runRepo: LaneRunRepositoryAdapter;
  readonly runJournal: LaneRunJournalAdapter;
  readonly attemptRepo: AttemptRepositoryAdapter;
  readonly grantRequests: readonly ConductorForgeGrantRequest[];
  readonly forgeRequests: readonly ExecuteAuthorizedForgeActionRequest[];
  readonly receiptRequests: readonly { attemptId: string; candidateHeadSha: string; kind: string }[];
  readonly enqueueCalls: { readonly count: number };
  readonly deps: AdvanceLaneRunDependencies;
  setReceiptAnswer(answer: FindLatestReceiptOfKindResult | 'throw'): void;
  setForgeAnswer(answer: ExecuteAuthorizedForgeActionResult | 'throw'): void;
  setGrantAnswer(answer: ConductorForgeGrantResult | 'throw'): void;
  setReceiptsAnswer(answer: AcceptanceReceiptsResult | 'throw'): void;
}

async function makeHarness(
  record: LaneRunRecord,
  attempts: readonly AttemptRecord[],
  options: { readonly premergeMode?: unknown } = {},
): Promise<Harness> {
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attemptRepo = new AttemptRepositoryAdapter();
  const executionJournal = new ExecutionJournalAdapter();
  const grantRequests: ConductorForgeGrantRequest[] = [];
  const forgeRequests: ExecuteAuthorizedForgeActionRequest[] = [];
  const receiptRequests: { attemptId: string; candidateHeadSha: string; kind: string }[] = [];
  const enqueueCalls = { count: 0 };
  let receiptAnswer: FindLatestReceiptOfKindResult | 'throw' = {
    outcome: 'not-found',
  };
  let forgeAnswer: ExecuteAuthorizedForgeActionResult | 'throw' = {
    outcome: 'executed',
    headSha: COMMIT,
  };
  let grantAnswer: ConductorForgeGrantResult | 'throw' = {
    outcome: 'issued',
    grantId: 'grant-conductor-example-1',
    decisionRevision: DECISION_REVISION,
  };
  let receiptsAnswer: AcceptanceReceiptsResult | 'throw' = {
    outcome: 'passed',
    receiptsId: RECEIPT_ID,
    assessedHeadSha: COMMIT,
  };

  const created = await runRepo.create(record);
  expect(created.outcome).toBe('saved');
  const leased = await runRepo.acquireLease(record.runId, {
    holderId: HOLDER,
    observedFence: 0,
    leaseUntilIso: LEASE_UNTIL,
    nowIso: NOW,
  });
  expect(leased.outcome).toBe('saved');
  for (const attempt of attempts) {
    await attemptRepo.saveAttempt(attempt);
  }

  const deps: AdvanceLaneRunDependencies = {
    runRepo,
    runJournal,
    attemptRepo,
    executionJournal,
    artifactPort: {
      readBriefManifest: async () => JSON.stringify({}),
      readBriefFile: async () => '# brief\n',
      verifyArtifactManifest: async () => ({ outcome: 'missing' }) as never,
    },
    reconcileAttempt: {
      reconcileAttempt: async () => ({
        outcome: 'active',
        attempt: attempts[attempts.length - 1] ?? attemptFixture(),
        status: {
          runnerReachable: 'reachable',
          workspacePreparation: 'prepared',
          workerCommand: 'active',
          completionReceipt: null,
          artifactsCollected: false,
        },
      }),
    },
    admission: {
      admit: async () => ({ outcome: 'admitted' }),
    },
    newUlid: makeUlidMinter(),
    acceptanceAssessment: {
      assessHeadAcceptance: async () => ({ outcome: 'accepted', receiptId: RECEIPT_ID, assessedHeadSha: COMMIT }),
      assessHeadReceipts: async (_request) => {
        if (
          receiptAnswer !== 'throw' &&
          receiptAnswer.outcome === 'found' &&
          receiptAnswer.receipt.kind === 'pre-merge' &&
          // RV3: only a receipt with a blocking finding blocks the receipts
          // assessment; a minor-only failed receipt passes (like the evidence
          // decider does).
          decideConductorReviewOutcome(receiptAnswer.receipt).outcome === 'failed'
        ) {
          return { outcome: 'rejected', reason: 'review-blocker' };
        }
        if (receiptsAnswer === 'throw') {
          throw new Error('receipts assessment unavailable');
        }
        return receiptsAnswer;
      },
    },
    conductorForgeGrant: {
      issueConductorForgeGrant: async (request) => {
        grantRequests.push(request);
        if (grantAnswer === 'throw') {
          throw new Error('grant unavailable');
        }
        return grantAnswer;
      },
    },
    executeForgeAction: {
      executeAuthorizedForgeAction: async (request) => {
        forgeRequests.push(request);
        if (forgeAnswer === 'throw') {
          throw new Error('forge unavailable');
        }
        return forgeAnswer;
      },
    },
    workOrderRepo: {
      findWorkOrderById: async (workOrderId) => makeWorkOrder({ id: workOrderId }),
    },
    reviewRequest: {
      requestReview: async () => ({ outcome: 'unknown', reason: 'delegate-failed' }),
      findReviewReceipt: async () => ({ outcome: 'not-found' }),
      findLatestReceiptOfKind: async (request) => {
        receiptRequests.push({
          attemptId: request.attemptId,
          candidateHeadSha: request.candidateHeadSha,
          kind: request.kind,
        });
        if (receiptAnswer === 'throw') {
          throw new Error('receipt unavailable');
        }
        return receiptAnswer;
      },
    },
    forgeRead: {
      readPullRequest: async () => ({
        outcome: 'found',
        pullRequest: {
          number: 7,
          state: 'open',
          mergeState: 'clean',
          headSha: COMMIT,
          headRef: BRANCH,
          isCrossRepository: false,
          headRepositoryOwner: 'owner-example',          baseRef: 'main',
          mergedAtIso: null,
          closedAtIso: null,
          mergeCommitSha: null,
        },
      }),
      isConfigured: () => true,
      listOpenPullRequestsByBase: async () => ({ outcome: "unavailable" as const, reason: "not-used" }),
    },
    ciState: {
      readHeadCiState: async (request) => ({ headSha: request.headSha, state: 'passed', reason: 'read' }),
    },
    // KS7b: the merge hand-off is the queue's; a counted enqueue refuses, so a
    // test that reaches it sees the call and nothing else.
    enqueueMerge: {
      enqueue: async () => {
        enqueueCalls.count += 1;
        return { outcome: 'refused', reason: 'invalid-head' };
      },
    },
    mergeQueue: { listMergeEntries: async () => [] },
    forgeRepository: { owner: 'owner-example', repo: 'repo-example' },
    ...(options.premergeMode !== undefined
      ? { premergeMode: options.premergeMode as PremergeMode }
      : {}),
  };

  return {
    runRepo,
    runJournal,
    attemptRepo,
    grantRequests,
    forgeRequests,
    receiptRequests,
    enqueueCalls,
    deps,
    setReceiptAnswer: (answer) => {
      receiptAnswer = answer;
    },
    setForgeAnswer: (answer) => {
      forgeAnswer = answer;
    },
    setGrantAnswer: (answer) => {
      grantAnswer = answer;
    },
    setReceiptsAnswer: (answer) => {
      receiptsAnswer = answer;
    },
  };
}

async function conduct(harness: Harness, state: Parameters<typeof laneRunConductEntry>[2], nowIso: string): Promise<void> {
  const entry = laneRunConductEntry(harness.deps.newUlid(), RUN_ID, state, nowIso);
  const appended = await harness.runJournal.append(entry);
  expect(appended.outcome).toBe('appended');
}

async function appendIntent(
  harness: Harness,
  key: string,
  mintedId: string | null,
  recordedAtIso: string,
): Promise<void> {
  const entry = laneRunIntentEntry(harness.deps.newUlid(), RUN_ID, key, mintedId, recordedAtIso);
  const appended = await harness.runJournal.append(entry);
  expect(appended.outcome).toBe('appended');
}

async function appendResult(
  harness: Harness,
  key: string,
  outcome: Parameters<typeof laneRunResultEntry>[3],
  reasonCode: Parameters<typeof laneRunResultEntry>[4],
  recordedAtIso: string,
): Promise<void> {
  const entry = laneRunResultEntry(harness.deps.newUlid(), RUN_ID, key, outcome, reasonCode, recordedAtIso);
  const appended = await harness.runJournal.append(entry);
  expect(appended.outcome).toBe('appended');
}

/** A collected attempt in `merging`, accepted at the collected head, PR open at the head. */
async function mergingHarness(
  record: LaneRunRecord = runRecord(),
  options: { readonly premergeMode?: unknown } = {},
): Promise<Harness> {
  const harness = await makeHarness(record, [attemptFixture()], options);
  await conduct(harness, 'merging', NOW);
  await appendIntent(harness, acceptKey(), null, NOW);
  await appendResult(harness, acceptKey(), 'completed', 'accepted', NOW);
  return harness;
}


// ---------------------------------------------------------------------------
// Decider: the pre-merge request rules
// ---------------------------------------------------------------------------

const FULL_HEAD = `${HEAD12}${'a'.repeat(28)}`;

function facts(overrides: Record<string, unknown> = {}): LaneRunFacts {
  return {
    state: 'awaiting-premerge',
    halted: false,
    stopMode: null,
    stopRequestedAtIso: null,
    stopGraceMinutes: 45,
    pendingIntent: null,
    admission: 'admitted',
    costCeilingReached: false,
    implementerSeat: { ok: true, seatIndex: 0 },
    reviewSeat: { ok: true, seatIndex: 0 },
    roundSeatIndexes: [],
    attempt: null,
    head12: HEAD12,
    headSha: FULL_HEAD,
    acceptedHead12: HEAD12,
    gate: 'none',
    gateCongestion: null,
    gateUnknown: null,
    briefCheck: { verdict: 'none', seatIndex: null, retries: 0 },
    codeReview: { verdict: 'none', seatIndex: null, retries: 0 },
    preMerge: 'unknown',
    premergePost: 'none',
    mergeEnqueue: 'none',
    acceptance: 'none',
    acceptanceRetry: null,
    ci: 'pending',
    pr: { state: 'open', head12: HEAD12, headSha: FULL_HEAD, containsLaneHead: true },
    refusedStep: null,
    merge: { oneWayDoor: false, policyGrant: true },
    ...overrides,
  } as unknown as LaneRunFacts;
}

function mergingFacts(overrides: Record<string, unknown> = {}): LaneRunFacts {
  return facts({
    state: 'merging',
    attempt: {
      attemptId: 'attempt-example-1', round: 0, seatIndex: 0, phase: 'running', stopReason: 'none',
      deadlineIso: null, stopsIssued: 0, dispatchResult: 'started', collection: null,
    },
    ...overrides,
  });
}

const PM_KEY = (seat: number, retry: 1 | null): string =>
  `${RUN_ID}/r0/pre-merge/${seat}@${HEAD12}${retry === null ? '' : '/retry1'}`;

function requestAct(seat: number, retry: 1 | null): LaneRunDecision {
  return { kind: 'act', step: 'pre-merge', key: PM_KEY(seat, retry), round: 0, seatIndex: seat, head12: HEAD12, retry };
}

const AMBIGUOUS_PM = (from: string): LaneRunDecision => ({
  kind: 'park', reason: 'ambiguous', qualifier: 'pre-merge', parkedFrom: from,
} as LaneRunDecision);

describe.each([
  ['awaiting-premerge', facts],
  ['merging', mergingFacts],
] as const)('RVU1 decider: an unparseable pre-merge verdict in %s', (state, build) => {
  const rec = runRecord();
  const decide = (extra: Record<string, unknown>): LaneRunDecision => nextLaneRunAction(rec, build(extra), NOW);

  it('re-requests once on the same seat (retry 1) and never enters fixing', () => {
    const decision = decide({ preMergeReview: { verdict: 'unknown', seatIndex: 0, retries: 0 } });
    expect(decision).toEqual(requestAct(0, 1));
    expect(decision).not.toMatchObject({ kind: 'enter' });
  });

  it('parks ambiguous pre-merge once the retry was spent', () => {
    expect(decide({ preMergeReview: { verdict: 'unknown', seatIndex: 0, retries: 1 } })).toEqual(AMBIGUOUS_PM(state));
  });

  it('parks ambiguous pre-merge when no review fact exists to retry from', () => {
    expect(decide({ preMergeReview: undefined })).toEqual(AMBIGUOUS_PM(state));
  });

  it('parks ambiguous pre-merge when the unread verdict has no seat to retry on', () => {
    expect(decide({ preMergeReview: { verdict: 'unknown', seatIndex: null, retries: 0 } })).toEqual(AMBIGUOUS_PM(state));
  });

  it('re-requests (retry null) instead of re-parking after a resume left verdict none', () => {
    expect(decide({ preMergeReview: { verdict: 'none', seatIndex: null, retries: 0 } })).toEqual(requestAct(0, null));
  });

  it('a decided review verdict never re-requests: passed or failed still parks ambiguous', () => {
    for (const verdict of ['passed', 'failed'] as const) {
      expect(decide({ preMergeReview: { verdict, seatIndex: 0, retries: 0 } })).toEqual(AMBIGUOUS_PM(state));
    }
  });

  it('a request in flight waits premerge-pending', () => {
    expect(decide({ preMergeReview: { verdict: 'pending', seatIndex: 0, retries: 0 } }))
      .toEqual({ kind: 'wait', reason: 'premerge-pending' });
  });
});

describe('RVU1 decider: merging keeps its hold when the review is not wired', () => {
  it('an unknown receipt with no review wiring does not request a review', () => {
    const decision = nextLaneRunAction(
      runRecord(),
      mergingFacts({ preMergeReviewWired: false, preMergeReview: { verdict: 'none', seatIndex: null, retries: 0 } }),
      NOW,
    );
    expect(decision).not.toMatchObject({ kind: 'act', step: 'pre-merge' });
  });
});

describe('RVU1 decider: hostile input is refused with a typed result and never throws', () => {
  const INCONSISTENT = { kind: 'wait', reason: 'facts-inconsistent' };
  const rec = runRecord();

  it.each([
    ['null facts', null],
    ['undefined facts', undefined],
    ['a number for facts', 7],
    ['a string for facts', 'facts'],
  ])('%s', (_title, value) => {
    expect(nextLaneRunAction(rec, value as unknown as LaneRunFacts, NOW)).toEqual(INCONSISTENT);
  });

  it('a throwing getter on the review fact', () => {
    const hostile = facts({});
    Object.defineProperty(hostile, 'preMergeReview', {
      get() {
        throw new Error('boom');
      },
      enumerable: true,
    });
    expect(nextLaneRunAction(rec, hostile, NOW)).toEqual(INCONSISTENT);
  });

  it.each([
    ['a numeric verdict', { verdict: 3, seatIndex: 0, retries: 0 }],
    ['a string seat index', { verdict: 'unknown', seatIndex: '0', retries: 0 }],
    ['a string retry count', { verdict: 'unknown', seatIndex: 0, retries: '0' }],
  ])('the review fact with %s', (_title, review) => {
    const decision = nextLaneRunAction(rec, facts({ preMergeReview: review }), NOW);
    expect(decision).not.toMatchObject({ kind: 'act' });
  });

  it.each([
    ['a string', 'later'],
    ['a number', 5],
    ['an array', []],
  ])('a non-object reviewTransportRetry (%s) at the review step', (_title, retry) => {
    const withRetry = { ...rec, reviewTransportRetry: retry } as unknown as typeof rec;
    expect(
      nextLaneRunAction(withRetry, facts({ preMergeReview: { verdict: 'none', seatIndex: null, retries: 0 } }), NOW),
    ).toEqual(INCONSISTENT);
  });
});

// ---------------------------------------------------------------------------
// Park notice: an ambiguous review park carries a question id
// ---------------------------------------------------------------------------

describe('RVU1 park notice through the real adapter', () => {
  async function parkWith(
    askOwnerQuestion: ((request: unknown) => Promise<unknown>) | undefined,
    qualifier: string | null,
    reason: 'ambiguous' | 'halted' = 'ambiguous',
  ) {
    const harness = await mergingHarness();
    const asked: unknown[] = [];
    const deps: AdvanceLaneRunDependencies = {
      ...harness.deps,
      parkNotice: new LaneRunParkNoticeAdapter(
        askOwnerQuestion === undefined
          ? undefined
          : {
              askOwnerQuestion: async (request) => {
                asked.push(request);
                return askOwnerQuestion(request);
              },
            },
      ),
    };
    const record = (await harness.runRepo.get(RUN_ID))!;
    const outcome = await performPark(
      { deps },
      record,
      reason,
      qualifier,
      'merging',
      { runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, halted: false, nowIso: LATER },
    );
    return { harness, asked, outcome, saved: await harness.runRepo.get(RUN_ID) };
  }

  it.each(['brief-check', 'code-review', 'pre-merge'])(
    'an ambiguous %s park asks one owner question and saves its id',
    async (qualifier) => {
      const { asked, outcome, saved } = await parkWith(
        async () => ({ outcome: 'asked', question: { questionId: 'q-review-1' } }),
        qualifier,
      );
      expect(outcome).toEqual({ outcome: 'parked', reason: 'ambiguous', qualifier });
      expect(asked).toHaveLength(1);
      expect(asked[0]).toMatchObject({
        title: 'Lane run parked: ambiguous outcome (ambiguous)',
        doorKind: 'two-way',
      });
      expect(saved?.parked).toMatchObject({ reason: 'ambiguous', qualifier, questionId: 'q-review-1' });
    },
  );

  it('an ambiguous park of another step (stop) asks no question', async () => {
    const { asked, saved } = await parkWith(async () => ({ outcome: 'asked', question: { questionId: 'q-x' } }), 'stop');
    expect(asked).toEqual([]);
    expect(saved?.parked).toMatchObject({ reason: 'ambiguous', qualifier: 'stop', questionId: null });
  });

  it('a refused, throwing or unbound question port still parks and leaves the id null', async () => {
    for (const ask of [
      async () => ({ outcome: 'refused', reason: 'nope' }),
      async () => {
        throw new Error('port down');
      },
      undefined,
    ]) {
      const { outcome, saved } = await parkWith(ask, 'pre-merge');
      expect(outcome).toEqual({ outcome: 'parked', reason: 'ambiguous', qualifier: 'pre-merge' });
      expect(saved?.parked).toMatchObject({ reason: 'ambiguous', qualifier: 'pre-merge', questionId: null });
    }
  });
});

// ---------------------------------------------------------------------------
// Resume: an ambiguous pre-merge park re-requests the review
// ---------------------------------------------------------------------------

describe('RVU1 resume of an ambiguous pre-merge park', () => {
  // Review intents of the parked generation are stamped LATER; the resume boundary must be after them.
  const RESUMED = '2026-10-27T10:02:00.000Z';
  const AFTER_RESUME = '2026-10-27T10:03:00.000Z';
  const PROSE = '# brief\n';
  const MANIFEST = JSON.stringify({ acceptanceChecks: ['check-1'] });
  const REVIEW_PLAN = {
    ...SEAT_PLAN,
    review: [
      { id: 'rev-1', model: 'review-model-1', tool: 'opencode' },
      { id: 'rev-2', model: 'review-model-2', tool: 'opencode' },
    ],
  };

  function unknownReceipt(requestId: string | null): FindLatestReceiptOfKindResult {
    return {
      outcome: 'found',
      receipt: {
        receiptId: 'pm-unknown-1', requestId, kind: 'pre-merge', reviewerModel: 'review-model-1',
        candidateHeadSha: COMMIT, verdict: 'unknown', findings: [],
      },
    };
  }

  async function setup() {
    const attempt = attemptFixture({
      seatPlan: REVIEW_PLAN,
      briefPackagePath: '.lane/brief-package',
      briefDigest: simpleDeterministicHexDigest(PROSE + '\n' + MANIFEST),
    });
    const harness = await makeHarness(runRecord(), [attempt], { premergeMode: 'auto-attest' });
    await conduct(harness, 'merging', NOW);
    await appendIntent(harness, acceptKey(), null, NOW);
    await appendResult(harness, acceptKey(), 'completed', 'accepted', NOW);
    const requests: ReviewRequest[] = [];
    const asked: unknown[] = [];
    const deps: AdvanceLaneRunDependencies = {
      ...harness.deps,
      sameModelFamily: (left, right) => left === right,
      artifactPort: {
        readBriefManifest: async () => MANIFEST,
        readBriefFile: async () => PROSE,
        verifyArtifactManifest: async () => ({ outcome: 'sealed' }) as never,
      },
      reviewAssessment: { openReviewAssessment: async () => ({ outcome: 'open' }) },
      reviewRequest: {
        ...harness.deps.reviewRequest!,
        requestReview: async (request) => {
          requests.push(request);
          return {
            outcome: 'receipt',
            receipt: {
              receiptId: 'pm-unknown-1', requestId: request.requestId, kind: 'pre-merge',
              reviewerModel: request.reviewerModel, candidateHeadSha: request.candidateHeadSha,
              verdict: 'unknown', findings: [],
            },
          };
        },
      },
      parkNotice: new LaneRunParkNoticeAdapter({
        askOwnerQuestion: async (request) => {
          asked.push(request);
          return { outcome: 'asked', question: { questionId: 'q-review-1' } };
        },
      }),
    };
    harness.setReceiptAnswer(unknownReceipt(null));
    const run = (nowIso: string = LATER) =>
      new AdvanceLaneRunUseCase(deps).advanceLaneRun({
        runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, halted: false, nowIso,
      });
    const resume = new ResumeLaneRunUseCase({
      runRepo: harness.runRepo, runJournal: harness.runJournal, newUlid: harness.deps.newUlid,
    });
    return { harness, requests, asked, run, resume };
  }

  it('re-requests an unparseable review once, parks with a question id, and a resume re-requests instead of re-parking', async () => {
    const { harness, requests, asked, run, resume } = await setup();
    // First pass: an unreadable receipt is requested afresh, never parked first.
    expect(await run()).toMatchObject({ outcome: 'acted', step: 'pre-merge' });
    expect(requests).toHaveLength(1);
    // Spend the one retry; the next advance parks.
    let parked = await run();
    for (let guard = 0; guard < 4 && parked.outcome !== 'parked'; guard += 1) {
      parked = await run();
    }
    expect(parked).toEqual({ outcome: 'parked', reason: 'ambiguous', qualifier: 'pre-merge' });
    const requestsAtPark = requests.length;
    expect(requestsAtPark).toBe(2);
    expect(asked).toHaveLength(1);
    const parkedRecord = await harness.runRepo.get(RUN_ID);
    expect(parkedRecord?.parked).toMatchObject({ reason: 'ambiguous', qualifier: 'pre-merge', questionId: 'q-review-1' });

    // A pre-merge request still in flight when the run parked (no result yet).
    const pendingKey = `${RUN_ID}/r0/pre-merge/1@${HEAD12}`;
    await appendIntent(harness, pendingKey, null, LATER);

    // A resume starts a new review generation.
    expect(await resume.requestResume({ runId: RUN_ID, via: 'cli', entryId: '01JB0000000000000000000099', nowIso: RESUMED }))
      .toMatchObject({ outcome: 'resume-recorded' });
    expect(await resume.applyPendingResume({ runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, nowIso: RESUMED }))
      .toMatchObject({ outcome: 'resumed' });
    const entries = await harness.runJournal.listForRun(RUN_ID);
    const resumedConduct = entries.filter((entry) => entry.kind === 'result' && entry.reasonCode === 'resumed' && entry.detail === 'review-retry');
    expect(resumedConduct).toHaveLength(1);
    const superseded = entries.filter(
      (entry) => entry.kind === 'result' && entry.reasonCode === 'review-superseded',
    );
    expect(superseded.map((entry) => [entry.key, entry.outcome])).toEqual([[pendingKey, 'reconciled']]);

    // The next advance asks for a fresh review rather than parking again.
    const after = await run(AFTER_RESUME);
    expect(after).toMatchObject({ outcome: 'acted', step: 'pre-merge' });
    expect(requests.length).toBe(requestsAtPark + 1);
  });

  it('an unreadable (unavailable) receipt with a review seat is re-requested once, then parks ambiguous with a question id', async () => {
    const { harness, requests, asked, run } = await setup();
    harness.setReceiptAnswer({ outcome: 'unavailable', reason: 'unreadable' });
    let parked = await run();
    for (let guard = 0; guard < 6 && parked.outcome !== 'parked'; guard += 1) {
      parked = await run();
    }
    expect(parked).toEqual({ outcome: 'parked', reason: 'ambiguous', qualifier: 'pre-merge' });
    expect(requests.length).toBeGreaterThanOrEqual(1);
    expect(asked).toHaveLength(1);
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.parked).toMatchObject({ reason: 'ambiguous', qualifier: 'pre-merge', questionId: 'q-review-1' });
  });

  it('a resume stamped at the same instant as the earlier review intent still starts a new generation', async () => {
    const { requests, run, resume } = await setup();
    let parked = await run();
    for (let guard = 0; guard < 4 && parked.outcome !== 'parked'; guard += 1) {
      parked = await run();
    }
    expect(parked).toMatchObject({ outcome: 'parked', reason: 'ambiguous' });
    const requestsAtPark = requests.length;
    // Every review intent so far is stamped LATER; resume at exactly LATER.
    expect(await resume.requestResume({ runId: RUN_ID, via: 'cli', entryId: '01JB0000000000000000000098', nowIso: LATER }))
      .toMatchObject({ outcome: 'resume-recorded' });
    expect(await resume.applyPendingResume({ runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, nowIso: LATER }))
      .toMatchObject({ outcome: 'resumed' });
    const after = await run(LATER);
    expect(after).toMatchObject({ outcome: 'acted', step: 'pre-merge' });
    expect(requests.length).toBe(requestsAtPark + 1);
  });
});

describe('RVU1 hostile input at the stored-record boundary', () => {
  it('a Proxy-wrapped stored lane run record leaves the repository parser as a plain copy, never as the Proxy', () => {
    const stored = JSON.parse(JSON.stringify(runRecord())) as object;
    const wrapped = new Proxy(stored, {});
    const parsed = parseLaneRunStateRecord(wrapped);
    expect(parsed).toBeDefined();
    expect(types.isProxy(parsed)).toBe(false);
    expect(snapshotPlainData(parsed, types.isProxy).ok).toBe(true);
  });
});
