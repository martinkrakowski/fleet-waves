/**
 * Unit tests for K6-5: the conductor's `act accept` through
 * `AcceptanceAssessmentPort` and the read-only `preMerge`, `ci` and `pr`
 * facts. The assessment maps by reason code only — never a blocker's text —
 * and the facts read the ports only past acceptance and never while halted.
 * Every store is in-memory; no forge, no CI, no subprocess, no network.
 */

import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import type { AttemptRecord, CollectedAttemptArtifacts } from '../../../domain/execution-records.js';
import { LaneRun } from '../../../domain/entities/LaneRun.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { buildLaneRunStepKey } from '../../../domain/lane-run-keys.js';
import { laneRunConductEntry, laneRunIntentEntry, laneRunResultEntry } from '../../../domain/lane-run-step-facts.js';
import { parkLabelOf } from '../../../domain/park-label.js';
import { parkCausesOf } from '../../../domain/park-causes.js';
import type {
  AcceptanceAssessmentRequest,
  AcceptanceAssessmentResult,
  AcceptanceReceiptsResult,
} from '../../ports/out/AcceptanceAssessmentPort.out-port.js';
import type { ReadHeadCiStateRequest, HeadCiStateRead } from '../../ports/out/CiStatePort.out-port.js';
import type { ReadPullRequestRequest, ReadPullRequestResult } from '../../ports/out/ForgeReadPort.out-port.js';
import type {
  FindLatestReceiptOfKindRequest,
  FindLatestReceiptOfKindResult,
} from '../../ports/out/ReviewRequestPort.out-port.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { AdvanceLaneRunUseCase } from '../AdvanceLaneRunUseCase.use-case.js';
import { RequestAttemptAcceptanceUseCase } from '../RequestAttemptAcceptanceUseCase.use-case.js';
import type { RequestAttemptAcceptanceDependencies } from '../RequestAttemptAcceptanceUseCase.use-case.js';
import { slowRunKindOf, unownedSlowRerunOf } from '../advance-lane-run/outside-owned.js';
import type { AdvanceStepContext } from '../advance-lane-run/step-context.js';
import { GatePredicateAdapter } from '../../../infrastructure/adapters/GatePredicateAdapter.adapter.js';
import { simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';
import type { AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-10-27T10:00:00.000Z';
const LATER = '2026-10-27T10:01:00.000Z';
const LEASE_UNTIL = '2026-10-27T10:05:00.000Z';
const HOLDER = 'driver';
const COMMIT = 'a'.repeat(40);
const MOVED_COMMIT = 'b'.repeat(40);
const SHA = 'c'.repeat(64);
const HEAD12 = 'a'.repeat(12);
const WORKTREE = '/tmp/opencode/wo-example-1/wt-example-1';
const BLOCKER_TEXT = 'blocker text example 1';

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

function attemptFixture(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: 'attempt-example-1',
    workOrderId: 'wo-example-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: WORKTREE,
    baseCommit: COMMIT,
    state: 'intent-recorded',
    outcome: null,
    briefDigest: SHA,
    briefPackagePath: '.lane/brief-package',
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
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

function collectedAttempt(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return attemptFixture({ state: 'collected', artifacts: COLLECTED_ARTIFACTS, ...overrides });
}

/** A run record via the domain entity, like the earlier K4 fixtures. */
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

function stepKey(parts: {
  readonly round: number;
  readonly step: 'prepare' | 'accept';
  readonly seatIndex: number;
  readonly attemptOrdinal: number | null;
  readonly head12: string | null;
  readonly retry?: number;
}): string {
  const built = buildLaneRunStepKey({
    runId: RUN_ID,
    round: parts.round,
    step: parts.step,
    seatIndex: parts.seatIndex,
    attemptOrdinal: parts.attemptOrdinal,
    head12: parts.head12,
    retry: parts.retry ?? null,
  });
  expect(built.ok).toBe(true);
  if (!built.ok) {
    throw new Error('fixture must build a step key');
  }
  return built.key;
}

function acceptKey(): string {
  return stepKey({ round: 0, step: 'accept', seatIndex: 0, attemptOrdinal: null, head12: HEAD12 });
}

/** A failed brief-check receipt at the collected head with one blocking (major) finding (RV3). */
const FAILED_BRIEF_CHECK_RECEIPT: FindLatestReceiptOfKindResult = {
  outcome: 'found',
  receipt: {
    receiptId: 'receipt-example-1',
    requestId: null,
    kind: 'brief-check',
    reviewerModel: 'reviewer-example-1',
    candidateHeadSha: COMMIT,
    verdict: 'failed',
    findings: [
      { findingId: 'finding-1', severity: 'major', summary: 'blocking review finding', filePath: 'src/ex.ts', line: 4 },
    ],
  },
};

/** A failed brief-check receipt at the collected head with one minor finding only (RV3: a pass). */
const MINOR_ONLY_BRIEF_CHECK_RECEIPT: FindLatestReceiptOfKindResult = {
  outcome: 'found',
  receipt: {
    receiptId: 'receipt-example-1',
    requestId: null,
    kind: 'brief-check',
    reviewerModel: 'reviewer-example-1',
    candidateHeadSha: COMMIT,
    verdict: 'failed',
    findings: [
      { findingId: 'finding-1', severity: 'minor', summary: 'minor review finding', filePath: 'src/ex.ts', line: 4 },
    ],
  },
};

interface Harness {
  readonly runRepo: LaneRunRepositoryAdapter;
  readonly runJournal: LaneRunJournalAdapter;
  readonly attemptRepo: AttemptRepositoryAdapter;
  readonly acceptanceRequests: readonly AcceptanceAssessmentRequest[];
  readonly receiptsRequests: readonly AcceptanceAssessmentRequest[];
  readonly ciRequests: readonly ReadHeadCiStateRequest[];
  readonly forgeRequests: readonly ReadPullRequestRequest[];
  readonly receiptRequests: readonly FindLatestReceiptOfKindRequest[];
  readonly portCalls: readonly string[];
  readonly deps: AdvanceLaneRunDependencies;
  setAcceptanceAnswer(answer: AcceptanceAssessmentResult | 'throw'): void;
  setReceiptsAnswer(answer: AcceptanceReceiptsResult | 'throw'): void;
  setCiAnswer(answer: HeadCiStateRead | 'throw'): void;
  setForgeAnswer(answer: ReadPullRequestResult | 'throw'): void;
  setReceiptAnswer(answer: FindLatestReceiptOfKindResult): void;
}

interface HarnessOptions {
  readonly wireAcceptance?: boolean;
  readonly wireCi?: boolean;
  readonly wireForge?: boolean;
  readonly wireReceiptRead?: boolean;
}

async function makeHarness(
  record: LaneRunRecord,
  attempts: readonly AttemptRecord[],
  options: HarnessOptions = {},
): Promise<Harness> {
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attemptRepo = new AttemptRepositoryAdapter();
  const executionJournal = new ExecutionJournalAdapter();
  const acceptanceRequests: AcceptanceAssessmentRequest[] = [];
  const receiptsRequests: AcceptanceAssessmentRequest[] = [];
  const ciRequests: ReadHeadCiStateRequest[] = [];
  const forgeRequests: ReadPullRequestRequest[] = [];
  const receiptRequests: FindLatestReceiptOfKindRequest[] = [];
  const portCalls: string[] = [];
  let acceptanceAnswer: AcceptanceAssessmentResult | 'throw' = { outcome: 'accepted', receiptId: 'receipt-example-1', assessedHeadSha: COMMIT };
  let receiptsAnswer: AcceptanceReceiptsResult | 'throw' = { outcome: 'passed', receiptsId: 'rcp-example-1', assessedHeadSha: COMMIT };
  let ciAnswer: HeadCiStateRead | 'throw' = { headSha: COMMIT, state: 'passed', reason: 'read' };
  let forgeAnswer: ReadPullRequestResult | 'throw' = {
    outcome: 'found',
    pullRequest: {
      number: 7,
      state: 'open',
      mergeState: 'clean',
      headSha: COMMIT,
      headRef: 'wt-example-1',
      isCrossRepository: false,
      headRepositoryOwner: 'example-owner',      baseRef: 'main',
      mergedAtIso: null,
      closedAtIso: null,
      mergeCommitSha: null,
    },
  };
  let receiptAnswer: FindLatestReceiptOfKindResult = { outcome: 'not-found' };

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
      readBriefManifest: async () => null,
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
    ...(options.wireAcceptance === false
      ? {}
      : {
          acceptanceAssessment: {
            assessHeadAcceptance: async (request) => {
              acceptanceRequests.push(request);
              portCalls.push('acceptance');
              if (acceptanceAnswer === 'throw') {
                throw new Error('assessment unavailable');
              }
              return acceptanceAnswer;
            },
            assessHeadReceipts: async (request) => {
              receiptsRequests.push(request);
              portCalls.push('receipts');
              if (receiptsAnswer === 'throw') {
                throw new Error('receipts assessment unavailable');
              }
              return receiptsAnswer;
            },
          },
        }),
    ...(options.wireCi === false
      ? {}
      : {
          ciState: {
            readHeadCiState: async (request) => {
              ciRequests.push(request);
              portCalls.push('ci');
              if (ciAnswer === 'throw') {
                throw new Error('ci unavailable');
              }
              return ciAnswer;
            },
          },
        }),
    ...(options.wireForge === false
      ? {}
      : {
          forgeRead: {
            readPullRequest: async (request) => {
              forgeRequests.push(request);
              portCalls.push('forge');
              if (forgeAnswer === 'throw') {
                throw new Error('forge unavailable');
              }
              return forgeAnswer;
            },
            isConfigured: () => true,
            listOpenPullRequestsByBase: async () => ({ outcome: "unavailable" as const, reason: "not-used" }),
          },
        }),
    ...(options.wireReceiptRead === false
      ? {}
      : {
          reviewRequest: {
            requestReview: async () => {
              throw new Error('not used by K6-5');
            },
            findReviewReceipt: async () => ({ outcome: 'not-found' }),
            findLatestReceiptOfKind: async (request) => {
              receiptRequests.push(request);
              portCalls.push('receipt');
              return receiptAnswer;
            },
          },
        }),
  };
  return {
    runRepo,
    runJournal,
    attemptRepo,
    acceptanceRequests,
    receiptsRequests,
    ciRequests,
    forgeRequests,
    receiptRequests,
    portCalls,
    deps,
    setAcceptanceAnswer: (answer) => {
      acceptanceAnswer = answer;
    },
    setReceiptsAnswer: (answer) => {
      receiptsAnswer = answer;
    },
    setCiAnswer: (answer) => {
      ciAnswer = answer;
    },
    setForgeAnswer: (answer) => {
      forgeAnswer = answer;
    },
    setReceiptAnswer: (answer) => {
      receiptAnswer = answer;
    },
  };
}

function advance(harness: Harness, overrides: Record<string, unknown> = {}) {
  const useCase = new AdvanceLaneRunUseCase(harness.deps);
  return useCase.advanceLaneRun({
    runId: RUN_ID,
    lease: { holderId: HOLDER, fence: 1 },
    halted: false,
    nowIso: LATER,
    ...overrides,
  });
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
  detail: string | null = null,
): Promise<void> {
  const entry = laneRunResultEntry(harness.deps.newUlid(), RUN_ID, key, outcome, reasonCode, recordedAtIso, detail);
  const appended = await harness.runJournal.append(entry);
  expect(appended.outcome).toBe('appended');
}

/** Simulate a conductor resume of a parked run: clear the park and enter accepting (KF-23). */
async function resumeAccepting(harness: Harness, nowIso: string): Promise<void> {
  const current = await harness.runRepo.get(RUN_ID);
  expect(current).not.toBeNull();
  if (current === null) {
    throw new Error('run missing');
  }
  const saved = await harness.runRepo.save(
    { ...current, parked: null, revision: current.revision + 1 },
    { holderId: HOLDER, fence: 1, nowIso },
  );
  expect(saved.outcome).toBe('saved');
  await conduct(harness, 'accepting', nowIso);
}

/** A collected attempt in `accepting`, placed by the run's round-0 seat 0. */
async function acceptingHarness(options: HarnessOptions = {}): Promise<Harness> {
  const harness = await makeHarness(runRecord(), [collectedAttempt()], options);
  await conduct(harness, 'accepting', NOW);
  return harness;
}

/** A collected attempt in a post-acceptance state, accepted at the collected head. */
async function acceptedHarness(
  state: 'awaiting-premerge' | 'pushing' | 'watching-ci',
  recordOverrides: Record<string, unknown> = {},
  options: HarnessOptions = {},
): Promise<Harness> {
  const harness = await makeHarness(runRecord(recordOverrides), [collectedAttempt()], options);
  await conduct(harness, state, NOW);
  await appendIntent(harness, acceptKey(), null, NOW);
  await appendResult(harness, acceptKey(), 'completed', 'accepted', NOW);
  return harness;
}

/** Stores one slow-phase predicate row of the attempt's head in journal run `10 + run` (run 0 is the first slow run). */
async function storeSlowPredicate(
  harness: Harness,
  run: number,
  verdict: 'fail' | 'unknown',
  files?: readonly string[],
  options: { readonly attemptId?: string; readonly truncated?: boolean; readonly detail?: string; readonly index?: number } = {},
): Promise<void> {
  const journal = harness.deps.executionJournal as unknown as { appendJournalEntry(entry: unknown): Promise<void> };
  const attemptId = options.attemptId ?? 'attempt-example-1';
  const suffix = `/g${String(10 + run)}:${String(options.index ?? 1)}`;
  await journal.appendJournalEntry({
    id: `${attemptId}:accept:${COMMIT}${suffix}`,
    attemptId,
    workOrderId: 'wo-example-1',
    action: 'accept',
    baseCommit: 'b'.repeat(40),
    recordedAtIso: NOW,
    sessionId: 'session-example-1',
    status: verdict === 'unknown' ? 'ambiguous' : 'refused',
    detail: options.detail ?? JSON.stringify({
      predicate: 'command 1: yarn test',
      kind: 'command',
      verdict,
      exitCode: 1,
      durationMs: 1,
      detail: 'exit 1',
      ...(files === undefined ? {} : { failingFiles: files }),
      ...(options.truncated === true ? { truncated: true } : {}),
    }),
  });
}

describe('AdvanceLaneRunUseCase accept act (K6-5)', () => {
  it('test 1: a passed receipts answer at the head journals accepted and the next advance enters opening-pr (Tier 2); assessHeadAcceptance is never called', async () => {
    const harness = await acceptingHarness();
    const first = await advance(harness);
    expect(first).toEqual({
      outcome: 'acted',
      step: 'accept',
      key: acceptKey(),
      result: 'completed',
      reasonCode: 'accepted',
    });
    expect(harness.receiptsRequests).toEqual([
      {
        attemptId: 'attempt-example-1',
        workOrderId: 'wo-example-1',
        candidateHeadSha: COMMIT,
        policyRevision: 'policy-example-1',
      },
    ]);
    expect(harness.acceptanceRequests).toEqual([]);
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'opening-pr' });
  });

  it('test 1b: Tier 1 with no PR enters opening-pr', async () => {
    const tier1 = await makeHarness(runRecord({ tier: 1 }), [collectedAttempt()]);
    await conduct(tier1, 'accepting', NOW);
    expect(await advance(tier1)).toEqual({
      outcome: 'acted',
      step: 'accept',
      key: acceptKey(),
      result: 'completed',
      reasonCode: 'accepted',
    });
    expect(await advance(tier1)).toEqual({ outcome: 'entered', state: 'opening-pr' });
  });

  it('test 2: a rejected receipts answer journals completed/acceptance-rejected and the next advance parks acceptance-rejected', async () => {
    const harness = await acceptingHarness();
    harness.setReceiptsAnswer({ outcome: 'rejected', reason: BLOCKER_TEXT });
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'accept',
      key: acceptKey(),
      result: 'completed',
      reasonCode: 'acceptance-rejected',
    });
    expect(harness.acceptanceRequests).toEqual([]);
    expect(await advance(harness)).toEqual({
      outcome: 'parked',
      reason: 'acceptance-rejected',
      qualifier: null,
    });
  });

  it('test 3: an unknown receipts answer is ambiguous, is retried once, and then parks ambiguous accept', async () => {
    const harness = await acceptingHarness();
    harness.setReceiptsAnswer({ outcome: 'unknown', reason: BLOCKER_TEXT });
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'accept',
      key: acceptKey(),
      result: 'ambiguous',
      reasonCode: 'acceptance-unknown',
    });
    // One automatic retry under the next accept key before the first park; the old result stays in the journal.
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'accept', result: 'ambiguous', reasonCode: 'acceptance-unknown' });
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'ambiguous', qualifier: 'accept' });
  });

  it('test 4: a passed receipts answer at a moved head is ambiguous, never a pass', async () => {
    const harness = await acceptingHarness();
    harness.setReceiptsAnswer({ outcome: 'passed', receiptsId: 'rcp-example-1', assessedHeadSha: MOVED_COMMIT });
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'accept',
      key: acceptKey(),
      result: 'ambiguous',
      reasonCode: 'acceptance-unknown',
    });
    // One automatic retry under the next accept key before the first park; the old result stays in the journal.
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'accept', result: 'ambiguous', reasonCode: 'acceptance-unknown' });
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'ambiguous', qualifier: 'accept' });
  });

  it('test 5: a thrown receipts assessment leaves the intent unread; the next advance reconciles by re-running the assessment', async () => {
    const harness = await acceptingHarness();
    harness.setReceiptsAnswer('throw');
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'accept',
      key: acceptKey(),
      result: 'ambiguous',
      reasonCode: 'acceptance-unknown',
    });
    // No result was journalled: the intent stays unread for the reconcile.
    const afterThrow = await harness.runJournal.listForRun(RUN_ID);
    expect(afterThrow.filter((entry) => entry.kind === 'result' && entry.key === acceptKey())).toEqual([]);
    // The next advance reconciles by calling the assessment again; when it answers
    // passed, it journals accepted — never a second intent.
    harness.setReceiptsAnswer({ outcome: 'passed', receiptsId: 'rcp-example-1', assessedHeadSha: COMMIT });
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'accept',
      key: acceptKey(),
      result: 'completed',
      reasonCode: 'accepted',
    });
    expect(harness.receiptsRequests).toHaveLength(2);
    expect(harness.acceptanceRequests).toEqual([]);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    const intents = entries.filter((entry) => entry.kind === 'intent' && entry.key === acceptKey());
    expect(intents).toHaveLength(1);
    expect(entries.some((entry) => entry.kind === 'result' && entry.key === acceptKey() && entry.outcome === 'completed' && entry.reasonCode === 'accepted')).toBe(true);
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'opening-pr' });
  });

  it('test 6: a pending accept intent from a crash reconciles by re-running the assessment once, with no second intent', async () => {
    const harness = await acceptingHarness();
    await appendIntent(harness, acceptKey(), null, NOW);
    expect(harness.acceptanceRequests).toEqual([]);
    const reconciled = await advance(harness);
    expect(reconciled).toEqual({
      outcome: 'acted',
      step: 'accept',
      key: acceptKey(),
      result: 'completed',
      reasonCode: 'accepted',
    });
    expect(harness.receiptsRequests).toHaveLength(1);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    const intents = entries.filter((entry) => entry.kind === 'intent' && entry.key === acceptKey());
    expect(intents).toHaveLength(1);
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'opening-pr' });
  });

  it('test 7: no acceptance assessment port is not-wired with its step and writes nothing', async () => {
    const harness = await acceptingHarness({ wireAcceptance: false });
    expect(await advance(harness)).toEqual({ outcome: 'not-wired', step: 'accept' });
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries.filter((entry) => entry.kind === 'intent' && entry.key === acceptKey())).toEqual([]);
  });

  it('test 8: the receipt id and no blocker text reach the journal; reason codes only', async () => {
    const harness = await acceptingHarness();
    harness.setReceiptsAnswer({
      outcome: 'rejected',
      reason: BLOCKER_TEXT,
      blockerDetails: [{ kind: 'ci-failed', text: BLOCKER_TEXT }],
    });
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'accept',
      key: acceptKey(),
      result: 'completed',
      reasonCode: 'acceptance-rejected',
    });
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries.some((entry) => entry.reasonCode === 'acceptance-rejected')).toBe(true);
    expect(entries.some((entry) => JSON.stringify(entry).includes(BLOCKER_TEXT))).toBe(false);
    expect(entries.some((entry) => JSON.stringify(entry).includes('rcp-example-1'))).toBe(false);
  });

  it('AR1: a rejection with other blockers and a failed review receipt journals the review-findings detail', async () => {
    const harness = await acceptingHarness();
    harness.setReceiptsAnswer({
      outcome: 'rejected',
      reason: BLOCKER_TEXT,
      blockerDetails: [
        { kind: 'other', text: BLOCKER_TEXT },
        { kind: 'other', text: 'second blocker text example' },
      ],
    });
    harness.setReceiptAnswer(FAILED_BRIEF_CHECK_RECEIPT);
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'accept',
      key: acceptKey(),
      result: 'completed',
      reasonCode: 'acceptance-rejected',
      detail: 'review-findings',
    });
    const entries = await harness.runJournal.listForRun(RUN_ID);
    const result = entries.find((entry) => entry.kind === 'result' && entry.key === acceptKey());
    expect(result).toMatchObject({ outcome: 'completed', reasonCode: 'acceptance-rejected', detail: 'review-findings' });
    expect(harness.receiptRequests).toEqual([
      { attemptId: 'attempt-example-1', candidateHeadSha: COMMIT, kind: 'brief-check' },
    ]);
  });

  it('AR1 (RV3): a minor-only failed brief-check receipt never carries the review-findings detail', async () => {
    const harness = await acceptingHarness();
    harness.setReceiptsAnswer({
      outcome: 'rejected',
      reason: BLOCKER_TEXT,
      blockerDetails: [
        { kind: 'other', text: BLOCKER_TEXT },
        { kind: 'other', text: 'second blocker text example' },
      ],
    });
    harness.setReceiptAnswer(MINOR_ONLY_BRIEF_CHECK_RECEIPT);
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'accept',
      key: acceptKey(),
      result: 'completed',
      reasonCode: 'acceptance-rejected',
    });
    const entries = await harness.runJournal.listForRun(RUN_ID);
    const result = entries.find((entry) => entry.kind === 'result' && entry.key === acceptKey());
    expect(result).toMatchObject({ outcome: 'completed', reasonCode: 'acceptance-rejected', detail: null });
  });

  it('AR1: a rejection with a door blocker never carries the review-findings detail', async () => {
    const harness = await acceptingHarness();
    harness.setReceiptsAnswer({
      outcome: 'rejected',
      reason: BLOCKER_TEXT,
      blockerDetails: [{ kind: 'door', text: BLOCKER_TEXT }],
    });
    harness.setReceiptAnswer(FAILED_BRIEF_CHECK_RECEIPT);
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'accept',
      key: acceptKey(),
      result: 'completed',
      reasonCode: 'acceptance-rejected',
    });
    const entries = await harness.runJournal.listForRun(RUN_ID);
    const result = entries.find((entry) => entry.kind === 'result' && entry.key === acceptKey());
    expect(result).toMatchObject({ outcome: 'completed', reasonCode: 'acceptance-rejected', detail: null });
    expect(harness.receiptRequests).toEqual([]);
  });

  it('AR1: a rejection whose receipts passed carries no review-findings detail', async () => {
    const harness = await acceptingHarness();
    harness.setReceiptsAnswer({
      outcome: 'rejected',
      reason: BLOCKER_TEXT,
      blockerDetails: [{ kind: 'other', text: BLOCKER_TEXT }],
    });
    // The receipt fake answers a found, passed receipt (F61 correction of the
    // AR1 fixture: the receipts "passed" case is not a not-found receipt).
    harness.setReceiptAnswer({
      outcome: 'found',
      receipt: {
        receiptId: 'receipt-example-1',
        requestId: null,
        kind: 'brief-check',
        reviewerModel: 'reviewer-example-1',
        candidateHeadSha: COMMIT,
        verdict: 'passed',
        findings: [],
      },
    });
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'accept',
      key: acceptKey(),
      result: 'completed',
      reasonCode: 'acceptance-rejected',
    });
    const entries = await harness.runJournal.listForRun(RUN_ID);
    const result = entries.find((entry) => entry.kind === 'result' && entry.key === acceptKey());
    expect(result).toMatchObject({ outcome: 'completed', reasonCode: 'acceptance-rejected', detail: null });
  });

  it('AR1: a rejected acceptance parks, resumes, and parks at once with no new accept intent', async () => {
    const harness = await acceptingHarness();
    harness.setReceiptsAnswer({ outcome: 'rejected', reason: BLOCKER_TEXT });
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'accept',
      key: acceptKey(),
      result: 'completed',
      reasonCode: 'acceptance-rejected',
    });
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'acceptance-rejected', qualifier: null });
    await resumeAccepting(harness, LATER);
    const receiptsBefore = harness.receiptsRequests.length;
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'acceptance-rejected', qualifier: null });
    // F61: the null-detail rejection is classified from the assessment once per
    // advance in accepting; the accept act itself did not run again.
    expect(harness.receiptsRequests.length - receiptsBefore).toBe(1);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    const intents = entries.filter((entry) => entry.kind === 'intent' && entry.key === acceptKey());
    expect(intents).toHaveLength(1);
  });

  it('an accept that ended unknown is retried under a new key once, parks, and an operator resume starts one more acceptance (AB-CB9H)', async () => {
    const harness = await acceptingHarness();
    harness.setReceiptsAnswer({ outcome: 'unknown', reason: BLOCKER_TEXT });
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'accept', key: acceptKey(), result: 'ambiguous', reasonCode: 'acceptance-unknown' });
    const retry1 = await advance(harness);
    expect(retry1).toMatchObject({ outcome: 'acted', step: 'accept', result: 'ambiguous', reasonCode: 'acceptance-unknown' });
    expect((retry1 as { key: string }).key).not.toBe(acceptKey());
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'ambiguous', qualifier: 'accept' });

    // The operator resumes: a third acceptance starts under yet another key, and a passing one is accepted.
    await resumeAccepting(harness, LATER);
    harness.setReceiptsAnswer({ outcome: 'passed', receiptsId: 'rcp-example-1', assessedHeadSha: COMMIT });
    const retry2 = await advance(harness);
    expect(retry2).toMatchObject({ outcome: 'acted', step: 'accept', result: 'completed', reasonCode: 'accepted' });
    const entries = await harness.runJournal.listForRun(RUN_ID);
    const results = entries.filter((entry) => entry.kind === 'result' && entry.reasonCode === 'acceptance-unknown');
    // The old results stay in the journal.
    expect(results).toHaveLength(2);
    expect(new Set(entries.filter((entry) => entry.kind === 'intent' && String(entry.key).includes('accept')).map((entry) => entry.key)).size).toBe(3);
  });

  it('an operator resume of an unknown accept that keeps answering unknown parks again after one new acceptance, never at once and never forever', async () => {
    const harness = await acceptingHarness();
    harness.setReceiptsAnswer({ outcome: 'unknown', reason: BLOCKER_TEXT });
    await advance(harness);
    await advance(harness);
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'ambiguous', qualifier: 'accept' });
    await resumeAccepting(harness, LATER);
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'accept', result: 'ambiguous' });
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'ambiguous', qualifier: 'accept' });
  });

  it('CB21: a second-review rejection journals its detail even beside another blocker kind', async () => {
    const harness = await acceptingHarness();
    harness.setReceiptsAnswer({
      outcome: 'rejected',
      reason: BLOCKER_TEXT,
      blockerDetails: [
        { kind: 'ci-pending', text: BLOCKER_TEXT },
        { kind: 'second-review-required', text: 'second blocker text example' },
      ],
    });
    expect(await advance(harness)).toMatchObject({
      outcome: 'acted',
      step: 'accept',
      reasonCode: 'acceptance-rejected',
      detail: 'second-review-required',
    });
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries.some((entry) => JSON.stringify(entry).includes(BLOCKER_TEXT))).toBe(false);
  });

  it('CB21: a failed review beside second-review and review-missing blockers routes to the fix round', async () => {
    const harness = await acceptingHarness();
    harness.setReceiptsAnswer({
      outcome: 'rejected',
      reason: BLOCKER_TEXT,
      blockerDetails: [
        { kind: 'review-missing', text: BLOCKER_TEXT },
        { kind: 'second-review-required', text: 'second blocker text example' },
      ],
    });
    harness.setReceiptAnswer(FAILED_BRIEF_CHECK_RECEIPT);
    expect(await advance(harness)).toMatchObject({ detail: 'review-findings' });
  });

  it('CB21: second-review and review-missing blockers with no failed review record the second-review detail', async () => {
    const harness = await acceptingHarness();
    harness.setReceiptsAnswer({
      outcome: 'rejected',
      reason: BLOCKER_TEXT,
      blockerDetails: [
        { kind: 'review-missing', text: BLOCKER_TEXT },
        { kind: 'second-review-required', text: 'second blocker text example' },
      ],
    });
    expect(await advance(harness)).toMatchObject({ detail: 'second-review-required' });
  });

  it('CB21: a failed review beside a second-review blocker still routes to the normal fix round', async () => {
    const harness = await acceptingHarness();
    harness.setReceiptsAnswer({
      outcome: 'rejected',
      reason: BLOCKER_TEXT,
      blockerDetails: [
        { kind: 'other', text: BLOCKER_TEXT },
        { kind: 'second-review-required', text: 'second blocker text example' },
      ],
    });
    harness.setReceiptAnswer(FAILED_BRIEF_CHECK_RECEIPT);
    expect(await advance(harness)).toMatchObject({ detail: 'review-findings' });
  });

  it('CB21: a second-review rejection with no eligible second seat parks second-review-unavailable', async () => {
    const harness = await acceptingHarness();
    await appendIntent(harness, acceptKey(), null, NOW);
    await appendResult(harness, acceptKey(), 'completed', 'acceptance-rejected', NOW, 'second-review-required');
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'second-review-unavailable', qualifier: null });
  });

  it('journals a seat-park label on a second-review park and the cap label once the cap is reached', async () => {
    const labelsOf = async (harness: Harness) =>
      (await harness.runJournal.listForRun(RUN_ID)).filter((entry) => entry.reasonCode === 'park-labelled').map((entry) => entry.detail);
    const first = await acceptingHarness();
    await appendIntent(first, acceptKey(), null, NOW);
    await appendResult(first, acceptKey(), 'completed', 'acceptance-rejected', NOW, 'second-review-required');
    expect(await advance(first)).toMatchObject({ outcome: 'parked', reason: 'second-review-unavailable' });
    expect(await labelsOf(first)).toEqual(['seat-park-second']);

    const capped = await acceptingHarness();
    Object.assign(capped.deps, { maxSeatParks: 1 });
    await appendIntent(capped, acceptKey(), null, NOW);
    await appendResult(capped, acceptKey(), 'completed', 'acceptance-rejected', NOW, 'second-review-required');
    expect(await advance(capped)).toMatchObject({ outcome: 'parked', reason: 'second-review-unavailable' });
    expect(await labelsOf(capped)).toEqual(['seat-park-cap-second']);
  });

  it('an operator resume of a capped park continues the run, the count survives, and the next park is capped again', async () => {
    const labelsOf = async (harness: Harness) =>
      (await harness.runJournal.listForRun(RUN_ID)).filter((entry) => entry.reasonCode === 'park-labelled').map((entry) => entry.detail);
    const harness = await acceptingHarness();
    Object.assign(harness.deps, { maxSeatParks: 1 });
    await appendIntent(harness, acceptKey(), null, NOW);
    await appendResult(harness, acceptKey(), 'completed', 'acceptance-rejected', NOW, 'second-review-required');
    expect(await advance(harness)).toMatchObject({ outcome: 'parked', reason: 'second-review-unavailable' });
    expect(await labelsOf(harness)).toEqual(['seat-park-cap-second']);
    // The operator resumes: the run continues (a retry accept is attempted), nothing was reset.
    await resumeAccepting(harness, LATER);
    harness.setReceiptsAnswer({
      outcome: 'rejected',
      reason: BLOCKER_TEXT,
      blockerDetails: [{ kind: 'second-review-required', text: BLOCKER_TEXT }],
    });
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'accept' });
    expect(await advance(harness)).toMatchObject({ outcome: 'parked', reason: 'second-review-unavailable' });
    // The count survived the resume: the second park is capped at once.
    expect(await labelsOf(harness)).toEqual(['seat-park-cap-second', 'seat-park-cap-second']);
  });

  it('CB21: a legacy null-detail park whose blocker is the second-review kind is reclassified, not re-parked generic', async () => {
    const harness = await acceptingHarness();
    await appendIntent(harness, acceptKey(), null, NOW);
    await appendResult(harness, acceptKey(), 'completed', 'acceptance-rejected', NOW);
    harness.setReceiptsAnswer({
      outcome: 'rejected',
      reason: BLOCKER_TEXT,
      blockerDetails: [{ kind: 'second-review-required', text: BLOCKER_TEXT }],
    });
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'second-review-unavailable', qualifier: null });
  });

  it('CB21: resuming a second-review park re-assesses the head under a retry key and accepts a now-passing assessment', async () => {
    const harness = await acceptingHarness();
    await appendIntent(harness, acceptKey(), null, NOW);
    await appendResult(harness, acceptKey(), 'completed', 'acceptance-rejected', NOW, 'second-review-required');
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'second-review-unavailable', qualifier: null });
    await resumeAccepting(harness, LATER);
    harness.setReceiptsAnswer({ outcome: 'passed', receiptsId: 'rcp-example-1', assessedHeadSha: COMMIT });
    const retryKey = stepKey({ round: 0, step: 'accept', seatIndex: 0, attemptOrdinal: null, head12: HEAD12, retry: 1 });
    expect(await advance(harness)).toMatchObject({
      outcome: 'acted',
      step: 'accept',
      key: retryKey,
      reasonCode: 'accepted',
    });
  });

  it('AR1: a review-blocked rejection in accepting enters fixing with no new accept intent', async () => {
    const harness = await acceptingHarness();
    await appendIntent(harness, acceptKey(), null, NOW);
    await appendResult(harness, acceptKey(), 'completed', 'acceptance-rejected', NOW, 'review-findings');
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });
    const entries = await harness.runJournal.listForRun(RUN_ID);
    const intents = entries.filter((entry) => entry.kind === 'intent' && entry.key === acceptKey());
    expect(intents).toHaveLength(1);
  });

  it('F61: a pre-AR1 rejection with a null detail and review blockers enters fixing', async () => {
    const harness = await acceptingHarness();
    // Journal the pre-AR1 rejection by hand: no detail on the accept result.
    await appendIntent(harness, acceptKey(), null, NOW);
    await appendResult(harness, acceptKey(), 'completed', 'acceptance-rejected', NOW);
    harness.setReceiptsAnswer({
      outcome: 'rejected',
      reason: BLOCKER_TEXT,
      blockerDetails: [{ kind: 'other', text: BLOCKER_TEXT }],
    });
    harness.setReceiptAnswer(FAILED_BRIEF_CHECK_RECEIPT);
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });
    const entries = await harness.runJournal.listForRun(RUN_ID);
    const intents = entries.filter((entry) => entry.kind === 'intent' && entry.key === acceptKey());
    expect(intents).toHaveLength(1);
  });

  it('F61: a pre-AR1 rejection with a null detail and a non-review blocker parks acceptance-rejected', async () => {
    const harness = await acceptingHarness();
    await appendIntent(harness, acceptKey(), null, NOW);
    await appendResult(harness, acceptKey(), 'completed', 'acceptance-rejected', NOW);
    harness.setReceiptsAnswer({
      outcome: 'rejected',
      reason: BLOCKER_TEXT,
      blockerDetails: [{ kind: 'door', text: BLOCKER_TEXT }],
    });
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'acceptance-rejected', qualifier: null });
    // RV3: the acceptance-rejected park reads the review receipts once (ordered
    // by parkedFrom) to attach the causing findings; with no failed review
    // receipt the parked record carries no findings field at all, never [].
    const parkedRecord = await harness.runRepo.get(RUN_ID);
    expect(parkedRecord?.parked?.findings).toBeUndefined();
    expect(harness.receiptRequests.map((request) => request.kind)).toEqual([
      'code-review',
      'brief-check',
      'pre-merge',
    ]);
  });

  it('AR1: a review-blocked rejection at round 2 parks with the accept intents unchanged', async () => {
    const harness = await makeHarness(
      runRecord({ round: 2, attemptIds: ['attempt-example-0', 'attempt-example-0a', 'attempt-example-1'] }),
      [collectedAttempt()],
    );
    await conduct(harness, 'accepting', NOW);
    await appendIntent(harness, acceptKey(), null, NOW);
    await appendResult(harness, acceptKey(), 'completed', 'acceptance-rejected', NOW, 'review-findings');
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'acceptance-rejected', qualifier: null });
    // A resumed run parks again instead of blocking-after-round-2, and never retries accept.
    await resumeAccepting(harness, LATER);
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'acceptance-rejected', qualifier: null });
    const entries = await harness.runJournal.listForRun(RUN_ID);
    const intents = entries.filter((entry) => entry.kind === 'intent' && entry.key === acceptKey());
    expect(intents).toHaveLength(1);
  });

  it('KF-23: a journal whose rejected result has no park after it still parks (no retry)', async () => {
    const harness = await acceptingHarness();
    harness.setReceiptsAnswer({ outcome: 'rejected', reason: BLOCKER_TEXT });
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'accept',
      key: acceptKey(),
      result: 'completed',
      reasonCode: 'acceptance-rejected',
    });
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'acceptance-rejected', qualifier: null });
  });
});

describe('CB16: consecutive unknown CI reads park the run ci-unreadable', () => {
  const unreadable = async () => {
    const harness = await acceptedHarness('watching-ci');
    harness.setCiAnswer({ headSha: MOVED_COMMIT, state: 'passed', reason: 'read' });
    return harness;
  };
  const counterOf = async (harness: Harness) => (await harness.runRepo.get(RUN_ID))?.ciUnreadable;
  const at = (seconds: number): string => new Date(Date.parse(LATER) + seconds * 1000).toISOString();
  /** One pass at `seconds` after LATER, with the lease renewed first (a lease lasts at most ten minutes). */
  const passAt = async (harness: Harness, seconds: number) => {
    const nowIso = at(seconds);
    const renewed = await harness.runRepo.renewLease(RUN_ID, {
      holderId: HOLDER, fence: 1, nowIso, leaseUntilIso: new Date(Date.parse(nowIso) + 5 * 60_000).toISOString(),
    });
    expect(renewed.outcome).toBe('saved');
    return advance(harness, { nowIso });
  };

  it('twelve fast reads (10 s apart, about two minutes) wait and never park', async () => {
    const harness = await unreadable();
    for (let read = 0; read < 12; read += 1) {
      expect(await passAt(harness, read * 10)).toEqual({ outcome: 'waiting', reason: 'ci-unknown' });
    }
    expect(await counterOf(harness)).toMatchObject({ count: 12, firstUnknownAtIso: LATER });
  });

  it('twenty minutes of unknowns (two minutes apart) park on the 11th read and clear the counter', async () => {
    const harness = await unreadable();
    for (let read = 0; read < 10; read += 1) {
      expect(await passAt(harness, read * 120)).toEqual({ outcome: 'waiting', reason: 'ci-unknown' });
    }
    expect(await passAt(harness, 20 * 60)).toEqual({ outcome: 'parked', reason: 'ci-unreadable', qualifier: null });
    const parked = await harness.runRepo.get(RUN_ID);
    expect(parked?.parked?.reason).toBe('ci-unreadable');
    expect(parked?.ciUnreadable ?? null).toBeNull();
  });

  it('a counter of the earlier shape (no start time) gets its start from the next counted read', async () => {
    const harness = await unreadable();
    const current = (await harness.runRepo.get(RUN_ID))!;
    const saved = await harness.runRepo.save(
      { ...current, ciUnreadable: { head12: HEAD12, count: 30 }, revision: current.revision + 1 },
      { holderId: HOLDER, fence: 1, nowIso: LATER },
    );
    expect(saved.outcome).toBe('saved');
    expect(await passAt(harness, 0)).toEqual({ outcome: 'waiting', reason: 'ci-unknown' });
    expect(await counterOf(harness)).toMatchObject({ count: 31, firstUnknownAtIso: LATER });
  });

  it('a known read in between resets the streak and its start time', async () => {
    const harness = await unreadable();
    for (let read = 0; read < 10; read += 1) {
      expect(await passAt(harness, read * 120)).toEqual({ outcome: 'waiting', reason: 'ci-unknown' });
    }
    harness.setCiAnswer({ headSha: COMMIT, state: 'pending', reason: 'read' });
    expect(await passAt(harness, 19 * 60)).toEqual({ outcome: 'waiting', reason: 'ci-pending' });
    expect((await counterOf(harness)) ?? null).toBeNull();
    harness.setCiAnswer({ headSha: MOVED_COMMIT, state: 'passed', reason: 'read' });
    // The next unknown read at 20 minutes starts a new streak; it must not park.
    expect(await passAt(harness, 20 * 60)).toEqual({ outcome: 'waiting', reason: 'ci-unknown' });
    expect(await counterOf(harness)).toMatchObject({ count: 1, firstUnknownAtIso: at(20 * 60) });
  });
});

describe('AdvanceLaneRunUseCase read-only facts (K6-5)', () => {
  it('test 9: in accepting no read port is called', async () => {
    const harness = await acceptingHarness();
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'accept',
      key: acceptKey(),
      result: 'completed',
      reasonCode: 'accepted',
    });
    expect(harness.portCalls).toEqual(['receipts']);
  });

  it('test 10: with every read port unbound the facts keep their hard-coded defaults', async () => {
    const waiting = await acceptedHarness('awaiting-premerge', {}, {
      wireCi: false,
      wireForge: false,
      wireReceiptRead: false,
    });
    // PMR1: no receipt and no reviewer seat is a seat outage, not a silent wait.
    expect(await advance(waiting)).toEqual({ outcome: 'parked', qualifier: null, reason: 'review-seat-unavailable' });
    const watching = await acceptedHarness('watching-ci', {}, { wireCi: false, wireForge: false, wireReceiptRead: false });
    expect(await advance(watching)).toEqual({ outcome: 'waiting', reason: 'ci-unknown' });
    const pushing = await acceptedHarness('pushing', {}, { wireCi: false, wireForge: false, wireReceiptRead: false });
    expect(await advance(pushing)).toEqual({ outcome: 'waiting', reason: 'facts-inconsistent' });
  });

  it('test 11: a passed pre-merge receipt enters opening-pr; a not-found one asks for a review (PMR1)', async () => {
    const passed = await acceptedHarness('awaiting-premerge');
    passed.setReceiptAnswer({
      outcome: 'found',
      receipt: {
        receiptId: 'receipt-example-1',
        requestId: 'request-example-1',
        kind: 'pre-merge',
        reviewerModel: 'reviewer-example-1',
        candidateHeadSha: COMMIT,
        verdict: 'passed',
        findings: [],
      },
    });
    expect(await advance(passed)).toEqual({ outcome: 'entered', state: 'opening-pr' });
    expect(passed.receiptRequests).toEqual([
      { attemptId: 'attempt-example-1', candidateHeadSha: COMMIT, kind: 'pre-merge' },
    ]);
    const none = await acceptedHarness('awaiting-premerge');
    // PMR1: a not-found receipt asks for a review; with no seat wired the run parks seat-unavailable.
    expect(await advance(none)).toEqual({ outcome: 'parked', qualifier: null, reason: 'review-seat-unavailable' });
  });

  it('test 12: an unknown or unavailable pre-merge receipt is re-requested once (RVU1), so with no review seat it parks review-seat-unavailable; a failed one with a blocking finding at round 2 parks blocker-after-round-2 with non-empty findings; a failed one with zero findings (an unparseable verdict, RV3) is treated the same way', async () => {
    const unknown = await acceptedHarness('awaiting-premerge');
    unknown.setReceiptAnswer({
      outcome: 'found',
      receipt: {
        receiptId: 'receipt-example-1',
        requestId: 'request-example-1',
        kind: 'pre-merge',
        reviewerModel: 'reviewer-example-1',
        candidateHeadSha: COMMIT,
        verdict: 'unknown',
        findings: [],
      },
    });
    // RVU1: an unreadable receipt is re-requested before it parks; this harness wires no review seat.
    expect(await advance(unknown)).toEqual({ outcome: 'parked', reason: 'review-seat-unavailable', qualifier: null });
    const unavailable = await acceptedHarness('awaiting-premerge');
    unavailable.setReceiptAnswer({ outcome: 'unavailable', reason: 'unreadable' });
    expect(await advance(unavailable)).toEqual({ outcome: 'parked', reason: 'review-seat-unavailable', qualifier: null });
    // (i) A failed pre-merge receipt with a blocking finding parks
    // blocker-after-round-2 at round 2 with the causing findings attached.
    const failedBlocking = await acceptedHarness('awaiting-premerge', { round: 2, attemptIds: ['attempt-example-0', 'attempt-example-0a', 'attempt-example-1'] });
    failedBlocking.setReceiptAnswer({
      outcome: 'found',
      receipt: {
        receiptId: 'receipt-example-1',
        requestId: 'request-example-1',
        kind: 'pre-merge',
        reviewerModel: 'reviewer-example-1',
        candidateHeadSha: COMMIT,
        verdict: 'failed',
        findings: [
          { findingId: 'finding-1', severity: 'major', summary: 'a blocking pre-merge finding', filePath: 'src/ex.ts', line: 4 },
        ],
      },
    });
    const blockingPark = await advance(failedBlocking);
    expect(blockingPark).toEqual({ outcome: 'parked', reason: 'blocker-after-round-2', qualifier: null });
    const blockingRecord = await failedBlocking.runRepo.get(RUN_ID);
    expect(blockingRecord?.parked?.findings).toEqual([
      { findingId: 'finding-1', severity: 'major', summary: 'a blocking pre-merge finding', filePath: 'src/ex.ts', line: 4 },
    ]);
    // (ii) A failed pre-merge receipt with zero findings is an unparseable
    // verdict (RV3 req c): re-requested (RVU1), never a fix round; no seat here.
    const failedZero = await acceptedHarness('awaiting-premerge', { round: 2, attemptIds: ['attempt-example-0', 'attempt-example-0a', 'attempt-example-1'] });
    failedZero.setReceiptAnswer({
      outcome: 'found',
      receipt: {
        receiptId: 'receipt-example-1',
        requestId: 'request-example-1',
        kind: 'pre-merge',
        reviewerModel: 'reviewer-example-1',
        candidateHeadSha: COMMIT,
        verdict: 'failed',
        findings: [],
      },
    });
    expect(await advance(failedZero)).toEqual({ outcome: 'parked', reason: 'review-seat-unavailable', qualifier: null });
  });

  it('test 13: CI states pass through at the exact head; a head mismatch reads unknown', async () => {
    const pending = await acceptedHarness('watching-ci');
    pending.setCiAnswer({ headSha: COMMIT, state: 'pending', reason: 'read' });
    expect(await advance(pending)).toEqual({ outcome: 'waiting', reason: 'ci-pending' });
    expect(pending.ciRequests).toEqual([{ headSha: COMMIT }]);
    const passed = await acceptedHarness('watching-ci');
    expect(await advance(passed)).toEqual({ outcome: 'entered', state: 'merging' });
    const mismatch = await acceptedHarness('watching-ci');
    mismatch.setCiAnswer({ headSha: MOVED_COMMIT, state: 'passed', reason: 'read' });
    expect(await advance(mismatch)).toEqual({ outcome: 'waiting', reason: 'ci-unknown' });
    const failed = await acceptedHarness('watching-ci', { round: 2, attemptIds: ['attempt-example-0', 'attempt-example-0a', 'attempt-example-1'] });
    failed.setCiAnswer({ headSha: COMMIT, state: 'failed', reason: 'read' });
    expect(await advance(failed)).toEqual({ outcome: 'parked', reason: 'ci-failed-no-rounds', qualifier: null });
  });

  it('test 14: the PR is read by number when prNumber is set and by branch otherwise; not-found reads null', async () => {
    const byNumber = await acceptedHarness('pushing', { prNumber: 7 });
    expect(await advance(byNumber)).toEqual({ outcome: 'entered', state: 'watching-ci' });
    expect(byNumber.forgeRequests).toEqual([{ ref: { kind: 'number', number: 7 } }]);
    const byBranch = await acceptedHarness('pushing');
    expect(await advance(byBranch)).toEqual({ outcome: 'entered', state: 'watching-ci' });
    expect(byBranch.forgeRequests).toEqual([{ ref: { kind: 'branch', branchName: 'wt-example-1' } }]);
    const notFound = await acceptedHarness('pushing', { prNumber: 7 });
    notFound.setForgeAnswer({ outcome: 'not-found' });
    expect(await advance(notFound)).toEqual({ outcome: 'waiting', reason: 'facts-inconsistent' });
  });

  it('test 15: a halted advance calls no read port and waits halted', async () => {
    const harness = await acceptedHarness('awaiting-premerge');
    expect(await advance(harness, { halted: true })).toEqual({
      outcome: 'waiting',
      reason: 'halted',
    });
    expect(harness.portCalls).toEqual([]);
  });
});

describe('AdvanceLaneRunUseCase accept act: a refusal names its blocker', () => {
  it('journals the blocker code, and the park cause shows it', async () => {
    const harness = await acceptingHarness();
    harness.setReceiptsAnswer({
      outcome: 'rejected', reason: BLOCKER_TEXT, blockerDetails: [{ kind: 'other', text: BLOCKER_TEXT }], blockerCode: 'check-failed',
    });
    expect(await advance(harness)).toMatchObject({ reasonCode: 'acceptance-rejected', detail: 'check-failed' });
    expect(await advance(harness)).toMatchObject({ outcome: 'parked', reason: 'acceptance-rejected' });
    const causes = parkCausesOf(await harness.runJournal.listForRun(RUN_ID), RUN_ID, 0, types.isProxy).causes;
    expect(causes[0]).toMatchObject({ step: 'accept', detail: 'check-failed' });
  });

  it('journals no detail for a code outside the fixed list', async () => {
    const harness = await acceptingHarness();
    harness.setReceiptsAnswer({
      outcome: 'rejected', reason: BLOCKER_TEXT, blockerDetails: [{ kind: 'other', text: BLOCKER_TEXT }], blockerCode: BLOCKER_TEXT,
    });
    const result = await advance(harness);
    expect(result).toMatchObject({ reasonCode: 'acceptance-rejected' });
    expect(result).not.toHaveProperty('detail');
  });
});

describe('AdvanceLaneRunUseCase accept act: the slow gate phase (GATEPHASE)', () => {
  type GateAnswer = Awaited<ReturnType<NonNullable<AdvanceLaneRunDependencies['evaluateAttemptGate']>['evaluateAttemptGate']>>;

  function wireGate(harness: Harness, answer: GateAnswer | 'throw') {
    const requests: unknown[] = [];
    (harness.deps as { gatePhases?: boolean }).gatePhases = true;
    (harness.deps as { evaluateAttemptGate?: unknown }).evaluateAttemptGate = {
      evaluateAttemptGate: async (request: unknown) => {
        requests.push(request);
        (harness.portCalls as string[]).push('gate');
        if (answer === 'throw') {
          throw new Error('gate unavailable');
        }
        return answer;
      },
    };
    return requests;
  }

  it('asks for the slow phase before the assessment and accepts when it passes', async () => {
    const harness = await acceptingHarness();
    const requests = wireGate(harness, { verdict: 'passed', results: [], commandIndexes: [] });
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'accept', result: 'completed', reasonCode: 'accepted' });
    expect(requests).toEqual([
      { attemptId: 'attempt-example-1', candidateHeadSha: COMMIT, phase: 'slow', allowPending: true },
    ]);
    expect(harness.portCalls.indexOf('gate')).toBeLessThan(harness.portCalls.indexOf('receipts'));
  });

  it('waits on a pending slow gate and journals nothing: the assessment is not asked and the intent stays open', async () => {
    const harness = await acceptingHarness();
    wireGate(harness, { verdict: 'pending', reason: 'gate jobs are running' });
    expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'gate-pending' });
    expect(harness.receiptsRequests).toEqual([]);
    expect(harness.portCalls).not.toContain('receipts');
  });

  it('routes a slow-gate failure after the reviews passed to a fix round, never to a merge', async () => {
    const harness = await acceptingHarness();
    wireGate(harness, { verdict: 'failed', reason: 'Gate predicate command 2: yarn test fail', results: [], commandIndexes: [1] });
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'accept',
      key: acceptKey(),
      result: 'completed',
      reasonCode: 'acceptance-rejected',
      detail: 'slow-gate',
    });
    expect(harness.receiptsRequests).toEqual([]);
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });
  });

  it('an unknown slow gate is never a pass: it journals an ambiguous accept and asks for no assessment', async () => {
    // A thrown gate stays an ambiguous accept; a gate that answered with no verdict is an infrastructure answer (SLOWGATE).
    const thrown = await acceptingHarness();
    wireGate(thrown, 'throw');
    expect(await advance(thrown)).toMatchObject({ outcome: 'acted', step: 'accept', result: 'ambiguous', reasonCode: 'acceptance-unknown' });
    expect(thrown.receiptsRequests).toEqual([]);
    const unknown = await acceptingHarness();
    wireGate(unknown, { verdict: 'unknown', reason: 'Unknown: gate evaluation did not finish' });
    expect(await advance(unknown)).toMatchObject({ outcome: 'acted', step: 'accept', result: 'completed', reasonCode: 'acceptance-rejected', detail: 'slow-gate-infra' });
    expect(unknown.receiptsRequests).toEqual([]);
  });

  it('keeps today path when no gate port is wired', async () => {
    const harness = await acceptingHarness();
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'accept', result: 'completed', reasonCode: 'accepted' });
  });

  it('with the switch off the gate is never asked for a second phase', async () => {
    const harness = await acceptingHarness();
    const requests = wireGate(harness, { verdict: 'failed', reason: 'must not be asked' });
    (harness.deps as { gatePhases?: boolean }).gatePhases = false;
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'accept', result: 'completed', reasonCode: 'accepted' });
    expect(requests).toEqual([]);
  });

  async function phasedGatePassed(harness: Harness): Promise<void> {
    const key = stepKey({ round: 0, step: 'gate' as never, seatIndex: 0, attemptOrdinal: null, head12: HEAD12 });
    await appendIntent(harness, key, null, NOW);
    await appendResult(harness, key, 'completed', 'gate-passed', NOW, 'phased');
  }

  it('fails closed when the switch went off after a gate that passed only its fast phase', async () => {
    const harness = await acceptingHarness();
    await phasedGatePassed(harness);
    const requests = wireGate(harness, { verdict: 'passed', results: [], commandIndexes: [] });
    (harness.deps as { gatePhases?: boolean }).gatePhases = false;
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'accept', result: 'ambiguous', reasonCode: 'acceptance-unknown' });
    expect(requests).toEqual([]);
    expect(harness.receiptsRequests).toEqual([]);
  });

  it('end to end from a phase-one pass: the slow phase runs, the accept passes and the run opens the pull request', async () => {
    const harness = await acceptingHarness();
    await phasedGatePassed(harness);
    const requests = wireGate(harness, { verdict: 'passed', results: [], commandIndexes: [1] });
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'accept', result: 'completed', reasonCode: 'accepted' });
    expect(requests).toHaveLength(1);
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'opening-pr' });
  });

  // SLOWGATE: the slow phase gets one more run of its failed commands before the head is rejected, and an
  // infrastructure answer is retried a bounded number of times without using up that one retry.
  type SlowAnswer = 'failed' | 'unknown' | 'passed' | 'changed';

  /** Wires a scripted slow gate: each call answers the next entry; the failing predicate names `files`. */
  async function scriptedSlowGate(
    harness: Harness,
    answers: readonly SlowAnswer[],
    options: { readonly files?: readonly string[]; readonly owned?: readonly string[]; readonly stored?: 'fail' | 'unknown' | 'none' } = {},
  ): Promise<unknown[]> {
    const requests: unknown[] = [];
    const queue = [...answers];
    (harness.deps as { gatePhases?: boolean }).gatePhases = true;
    (harness.deps as { workOrderRepo?: unknown }).workOrderRepo = {
      findWorkOrderById: async () => ({ ownedPaths: options.owned ?? ['packages/mine/src'] }),
    };
    if (options.stored !== 'none') {
      await storeSlowPredicate(harness, 0, options.stored ?? 'fail', options.files);
    }
    (harness.deps as { evaluateAttemptGate?: unknown }).evaluateAttemptGate = {
      evaluateAttemptGate: async (request: unknown) => {
        requests.push(request);
        const next = queue.shift() ?? 'passed';
        if (next === 'passed') {
          return { verdict: 'passed', results: [], commandIndexes: [] };
        }
        if (next === 'changed') {
          return { verdict: 'unknown', reason: 'no result', gitFolderChanged: 'the .git folder of the worktree changed before the command' };
        }
        return next === 'failed' ? { verdict: 'failed', reason: 'slow failed', results: [], commandIndexes: [1] } : { verdict: 'unknown', reason: 'no slot' };
      },
    };
    return requests;
  }

  it('retries a slow-gate failure once when it names only files outside the lane, and accepts when the retry passes', async () => {
    const harness = await acceptingHarness();
    const requests = await scriptedSlowGate(harness, ['failed', 'passed'], { files: ['packages/other/src/daemon.test.ts'] });
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'accept', reasonCode: 'acceptance-rejected', detail: 'slow-gate' });
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'accept', result: 'completed', reasonCode: 'accepted' });
    expect(requests).toMatchObject([{ phase: 'slow' }, { phase: 'slow', gateRun: 1 }]);
  });

  it('a second slow-gate failure at the same head goes to the fix round: no loop, never a pass', async () => {
    const harness = await acceptingHarness();
    const requests = await scriptedSlowGate(harness, ['failed', 'failed', 'failed'], { files: ['packages/other/src/daemon.test.ts'] });
    await advance(harness);
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'accept', reasonCode: 'acceptance-rejected', detail: 'slow-gate' });
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });
    expect(requests).toHaveLength(2);
  });

  /** Wires `readChangedPaths` on the harness's artifact port; `answer` may be a list, `null` or `'throw'`. */
  function wireChangedPaths(harness: Harness, answer: readonly string[] | null | 'throw'): unknown[][] {
    const calls: unknown[][] = [];
    (harness.deps.artifactPort as { readChangedPaths?: unknown }).readChangedPaths = async (...args: unknown[]) => {
      calls.push(args);
      if (answer === 'throw') {
        throw new Error('diff unreadable');
      }
      return answer;
    };
    return calls;
  }

  it('does not retry away a failure in a file the lane owns: it is recorded and goes to the fix round', async () => {
    const harness = await acceptingHarness();
    const requests = await scriptedSlowGate(harness, ['failed', 'passed'], { files: ['packages/mine/src/a.test.ts'] });
    await advance(harness);
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });
    expect(requests).toHaveLength(1);
  });

  it("retries a slow-gate failure once when the failing file is in the same package but neither owned nor in the lane diff, and accepts when the retry passes", async () => {
    const harness = await acceptingHarness();
    const requests = await scriptedSlowGate(harness, ['failed', 'passed'], { files: ['packages/mine/test/b.test.ts'] });
    const diffCalls = wireChangedPaths(harness, ['packages/mine/src/other.ts']);
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'accept', reasonCode: 'acceptance-rejected', detail: 'slow-gate' });
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'accept', result: 'completed', reasonCode: 'accepted' });
    expect(requests).toHaveLength(2);
    expect(diffCalls).toHaveLength(1);
  });

  it('does not retry a slow-gate failure when the failing file is in the lane diff even if not in ownedPaths', async () => {
    // The failing file lies outside the lane's own package, so the lane's diff is the only thing that can hold the
    // retry back here: a rule about the package would let it through.
    const harness = await acceptingHarness();
    const requests = await scriptedSlowGate(harness, ['failed', 'passed'], { files: ['packages/other/src/daemon.test.ts'] });
    const diffCalls = wireChangedPaths(harness, ['packages/other/src/daemon.test.ts']);
    await advance(harness);
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });
    expect(requests).toHaveLength(1);
    expect(diffCalls).toHaveLength(1);
  });

  it('retries the same failing file once when the lane diff does not contain it', async () => {
    // The control of the test above: the diff was read and it does not name the failing file, so the retry stands.
    const harness = await acceptingHarness();
    const requests = await scriptedSlowGate(harness, ['failed', 'passed'], { files: ['packages/other/src/daemon.test.ts'] });
    const diffCalls = wireChangedPaths(harness, ['packages/mine/src/other.ts']);
    await advance(harness);
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'accept', result: 'completed', reasonCode: 'accepted' });
    expect(requests).toHaveLength(2);
    expect(diffCalls).toHaveLength(1);
  });

  it('fails closed without retrying when readChangedPaths throws or returns null', async () => {
    for (const answer of ['throw', null] as const) {
      const harness = await acceptingHarness();
      const requests = await scriptedSlowGate(harness, ['failed', 'passed'], { files: ['packages/other/src/daemon.test.ts'] });
      wireChangedPaths(harness, answer);
      await advance(harness);
      expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });
      expect(requests).toHaveLength(1);
    }
  });

  it('does not retry when the list of failing files was cut short', async () => {
    const harness = await acceptingHarness();
    const requests = await scriptedSlowGate(harness, ['failed', 'passed'], { stored: 'none' });
    await storeSlowPredicate(harness, 0, 'fail', ['packages/other/src/daemon.test.ts'], { truncated: true });
    await advance(harness);
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });
    expect(requests).toHaveLength(1);
  });

  it('does not retry when a gate row cannot be read', async () => {
    const harness = await acceptingHarness();
    const requests = await scriptedSlowGate(harness, ['failed', 'passed'], { stored: 'none' });
    // The readable row beside it speaks for a retry, so only the unreadable one can refuse it.
    await storeSlowPredicate(harness, 0, 'fail', ['packages/other/src/daemon.test.ts']);
    await storeSlowPredicate(harness, 0, 'fail', undefined, { index: 2, detail: 'not a stored predicate row' });
    await advance(harness);
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });
    expect(requests).toHaveLength(1);
  });

  it('keeps the artifact port bound when reading the lane diff', async () => {
    const harness = await acceptingHarness();
    const requests = await scriptedSlowGate(harness, ['failed', 'passed'], { files: ['packages/other/src/daemon.test.ts'] });
    const port = harness.deps.artifactPort as { readChangedPaths?: unknown; diffMarker: string };
    port.diffMarker = 'bound';
    port.readChangedPaths = async function (this: { diffMarker: string }) {
      return this.diffMarker === 'bound' ? ['packages/anywhere/doc.md'] : null;
    };
    await advance(harness);
    expect(await advance(harness)).toMatchObject({ result: 'completed', reasonCode: 'accepted' });
    expect(requests).toHaveLength(2);
  });

  it('does not retry a failure in a file changed in an earlier round when the latest attempt is a fix', async () => {
    // The fix attempt's own base covers only round 1; the failing file was changed in round 0, so only the run's
    // first attempt base reveals it as the lane's own change.
    const harness = await makeHarness(
      runRecord({ round: 1, attemptIds: ['attempt-example-1', 'attempt-fx-1'] }),
      [
        collectedAttempt(),
        collectedAttempt({ id: 'attempt-fx-1', kind: 'fix', fixNumber: 1, priorAttemptId: 'attempt-example-1', baseCommit: MOVED_COMMIT }),
      ],
    );
    const requests = await scriptedSlowGate(harness, ['failed', 'passed'], { stored: 'none' });
    const diffCalls = wireChangedPaths(harness, ['packages/mine/test/detached.test.ts']);
    await storeSlowPredicate(harness, 0, 'fail', ['packages/mine/test/detached.test.ts'], { attemptId: 'attempt-fx-1' });
    await appendIntent(harness, acceptKey(), null, NOW);
    await appendResult(harness, acceptKey(), 'completed', 'acceptance-rejected', NOW, 'slow-gate');
    await conduct(harness, 'accepting', NOW);
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });
    expect(requests).toHaveLength(0);
    expect(diffCalls).toHaveLength(1);
    expect(diffCalls[0]?.slice(0, 3)).toEqual([WORKTREE, COMMIT, COMMIT]);
  });

  const FAR_FILE = 'packages/other/src/daemon.test.ts';
  const slowRowDetail = (fields: Record<string, unknown>): string =>
    JSON.stringify({ predicate: 'command 1: yarn test', kind: 'command', verdict: 'fail', exitCode: 1, durationMs: 1, detail: 'exit 1', ...fields });

  /** One input of the retry decision; every field left out is readable and speaks for a retry. */
  interface RetryInputs {
    readonly detail?: string;
    /** The detail of a second row of the same gate run, beside the first one. */
    readonly secondDetail?: string;
    /** What `readChangedPaths` answers; a function is called, so that it can throw. */
    readonly diff?: unknown;
    readonly unwired?: boolean;
    readonly first?: (stored: AttemptRecord) => AttemptRecord | null;
    readonly latest?: Partial<AttemptRecord>;
  }

  /** A fix attempt whose slow gate failed at its head in a file outside the lane, with the given inputs of the decision. */
  async function slowFailureWith(inputs: RetryInputs): Promise<{ harness: Harness; requests: unknown[] }> {
    const harness = await makeHarness(
      runRecord({ round: 1, attemptIds: ['attempt-example-1', 'attempt-fx-1'] }),
      [
        collectedAttempt(),
        collectedAttempt({ id: 'attempt-fx-1', kind: 'fix', fixNumber: 1, priorAttemptId: 'attempt-example-1', baseCommit: MOVED_COMMIT, ...inputs.latest }),
      ],
    );
    const requests = await scriptedSlowGate(harness, ['passed'], { stored: 'none' });
    if (inputs.unwired !== true) {
      const diff = 'diff' in inputs ? inputs.diff : ['packages/mine/src/other.ts'];
      (harness.deps.artifactPort as { readChangedPaths?: unknown }).readChangedPaths = async () =>
        typeof diff === 'function' ? (diff as () => unknown)() : diff;
    }
    if (inputs.first !== undefined) {
      const change = inputs.first;
      const repo = harness.deps.attemptRepo;
      const find = repo.findAttemptById.bind(repo);
      repo.findAttemptById = async (id) => {
        const stored = await find(id);
        return id === 'attempt-example-1' && stored !== null ? change(stored) : stored;
      };
    }
    await storeSlowPredicate(harness, 0, 'fail', undefined, {
      attemptId: 'attempt-fx-1',
      detail: inputs.detail ?? slowRowDetail({ failingFiles: [FAR_FILE], failingFile: FAR_FILE }),
    });
    if (inputs.secondDetail !== undefined) {
      await storeSlowPredicate(harness, 0, 'fail', undefined, { attemptId: 'attempt-fx-1', index: 2, detail: inputs.secondDetail });
    }
    await appendIntent(harness, acceptKey(), null, NOW);
    await appendResult(harness, acceptKey(), 'completed', 'acceptance-rejected', NOW, 'slow-gate');
    await conduct(harness, 'accepting', NOW);
    return { harness, requests };
  }

  it.each<[string, RetryInputs]>([
    ['every input is readable', {}],
    ['the row names no file', { detail: slowRowDetail({ failingFiles: [], failingFile: null }) }],
    ['two rows are readable', { secondDetail: slowRowDetail({ failingFiles: [FAR_FILE] }) }],
    ['reading the diff is not wired', { unwired: true }],
  ])('retries a slow-gate failure once when %s', async (_name, inputs) => {
    const { harness, requests } = await slowFailureWith(inputs);
    expect(await advance(harness)).toMatchObject({ step: 'accept', result: 'completed', reasonCode: 'accepted' });
    expect(requests).toHaveLength(1);
  });

  it.each<[string, RetryInputs]>([
    ['the diff is empty', { diff: [] }],
    ['the diff is undefined', { diff: undefined }],
    ['the diff is a string', { diff: 'packages/mine/src/other.ts' }],
    ['the diff is an object like a list', { diff: { length: 1, 0: 'packages/mine/src/other.ts' } }],
    ['the diff holds an empty path', { diff: ['packages/mine/src/other.ts', ''] }],
    ['the diff holds a value that is no string', { diff: ['packages/mine/src/other.ts', 7] }],
    ['the diff has a hole', { diff: Object.assign(new Array<string>(2), { 0: 'packages/mine/src/other.ts' }) }],
    ['the diff holds an absolute path', { diff: ['/packages/mine/src/other.ts'] }],
    ['the diff holds a path with a parent segment', { diff: ['packages/mine/../other/src/daemon.test.ts'] }],
    ['the diff holds a path that is not in its plain form', { diff: ['./packages/other/src/daemon.test.ts'] }],
    ['the diff is longer than the bound', { diff: Array.from({ length: 10_001 }, (_, index) => `docs/${String(index)}.md`) }],
    ['reading the diff throws', { diff: () => { throw new Error('unreadable'); } }],
    ['the first attempt is missing', { first: () => null }],
    ['the first attempt has no base commit', { first: (stored) => ({ ...stored, baseCommit: undefined as unknown as string }) }],
    ['the base commit of the first attempt is cut short', { first: (stored) => ({ ...stored, baseCommit: 'abc' }) }],
    ['another attempt is answered for the first one', { first: (stored) => ({ ...stored, id: 'attempt-example-9' }) }],
    ['the latest attempt names no host', { latest: { runner: null } as Partial<AttemptRecord> }],
    ['the row lists its files as a string', { detail: slowRowDetail({ failingFiles: FAR_FILE }) }],
    ['the row names one file and has no list', { detail: slowRowDetail({ failingFile: 'packages/mine/src/a.test.ts' }) }],
    ['the row names a file its list leaves out', { detail: slowRowDetail({ failingFiles: [FAR_FILE], failingFile: 'packages/mine/src/a.test.ts' }) }],
    ['the row marks a missing list as cut short', { detail: slowRowDetail({ truncated: true }) }],
    ['the mark of a list cut short is no boolean', { detail: slowRowDetail({ failingFiles: [FAR_FILE], truncated: 'true' }) }],
    ['a row beside a readable one is cut short', { secondDetail: slowRowDetail({ failingFiles: [FAR_FILE] }).slice(0, -5) }],
  ])('never retries a slow-gate failure when %s', async (_name, inputs) => {
    const { harness, requests } = await slowFailureWith(inputs);
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });
    expect(requests).toHaveLength(0);
  });

  it('retries a failure that names no file once; an unreadable work order is never retried', async () => {
    const harness = await acceptingHarness();
    const requests = await scriptedSlowGate(harness, ['failed', 'passed']);
    await advance(harness);
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'accept', reasonCode: 'accepted' });
    expect(requests).toHaveLength(2);

    const unreadable = await acceptingHarness();
    await scriptedSlowGate(unreadable, ['failed', 'passed']);
    (unreadable.deps as { workOrderRepo?: unknown }).workOrderRepo = { findWorkOrderById: async () => { throw new Error('unreadable'); } };
    await advance(unreadable);
    expect(await advance(unreadable)).toEqual({ outcome: 'entered', state: 'fixing' });
  });

  it('retries an infrastructure answer up to a bound, then parks ambiguous, never passing it', async () => {
    const harness = await acceptingHarness();
    const requests = await scriptedSlowGate(harness, ['unknown', 'unknown', 'unknown', 'passed'], { stored: 'unknown' });
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'accept', result: 'completed', reasonCode: 'acceptance-rejected', detail: 'slow-gate-infra' });
    expect(await advance(harness)).toMatchObject({ result: 'completed', detail: 'slow-gate-infra' });
    expect(await advance(harness)).toMatchObject({ result: 'completed', detail: 'slow-gate-infra' });
    expect(await advance(harness)).toMatchObject({ outcome: 'parked', reason: 'ambiguous' });
    expect(requests).toHaveLength(3);
  });

  it('a .git folder that changed during a slow check parks at once under its own label, and each resume runs the slow gate once', async () => {
    const harness = await acceptingHarness();
    // A stored failure of the same run does not turn the answer into a fix round.
    const requests = await scriptedSlowGate(harness, ['changed', 'changed', 'passed'], { stored: 'fail' });
    for (let run = 1; run <= 2; run += 1) {
      expect(await advance(harness)).toMatchObject({ step: 'accept', result: 'completed', reasonCode: 'acceptance-rejected', detail: 'git-folder-changed-before-the-command' });
      expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'gate-infrastructure', qualifier: null });
      expect(parkLabelOf(await harness.runJournal.listForRun(RUN_ID), RUN_ID)).toBe('git-folder-changed');
      await advance(harness);
      expect(requests).toHaveLength(run);
      await resumeAccepting(harness, LATER);
    }
    expect(await advance(harness)).toMatchObject({ step: 'accept', result: 'completed', reasonCode: 'accepted' });
    expect(requests).toHaveLength(3);
  });

  it('after the infrastructure retries are spent, each resume runs the slow gate once more, and its pass is accepted', async () => {
    const harness = await acceptingHarness();
    const requests = await scriptedSlowGate(harness, ['unknown', 'unknown', 'unknown', 'unknown', 'passed'], { stored: 'unknown' });
    for (let run = 0; run < 3; run += 1) {
      expect(await advance(harness)).toMatchObject({ step: 'accept', reasonCode: 'acceptance-rejected', detail: 'slow-gate-infra' });
    }
    expect(await advance(harness)).toMatchObject({ outcome: 'parked', reason: 'ambiguous', qualifier: 'accept' });
    await resumeAccepting(harness, LATER);
    expect(await advance(harness)).toMatchObject({ step: 'accept', reasonCode: 'acceptance-rejected', detail: 'slow-gate-infra' });
    // One run per resume: without a new resume the run parks again.
    expect(await advance(harness)).toMatchObject({ outcome: 'parked', reason: 'ambiguous', qualifier: 'accept' });
    expect(requests).toHaveLength(4);
    await resumeAccepting(harness, LATER);
    expect(await advance(harness)).toMatchObject({ step: 'accept', result: 'completed', reasonCode: 'accepted' });
    expect(requests).toHaveLength(5);
  });

  it('resumes after the infrastructure retries run the slow gate up to the last accept key, then only park, and the park cause says which', async () => {
    const harness = await acceptingHarness();
    const requests = await scriptedSlowGate(harness, new Array<SlowAnswer>(12).fill('unknown'), { stored: 'unknown' });
    for (let run = 0; run < 3; run += 1) {
      await advance(harness);
    }
    expect(await advance(harness)).toMatchObject({ outcome: 'parked', reason: 'ambiguous' });
    const resumeHelps = async () =>
      parkCausesOf(await harness.runJournal.listForRun(RUN_ID), RUN_ID, 0, types.isProxy).causes[0]?.resumeHelps;
    // Runs 3 to 9: one per resume, the last under `/retry9`.
    for (let run = 3; run <= 9; run += 1) {
      expect(await resumeHelps()).toBe(true);
      await resumeAccepting(harness, LATER);
      expect(await advance(harness)).toMatchObject({ step: 'accept', detail: 'slow-gate-infra' });
      expect(requests.at(-1)).toMatchObject({ gateRun: run });
      expect(await advance(harness)).toMatchObject({ outcome: 'parked', reason: 'ambiguous' });
    }
    expect(await resumeHelps()).toBe(false);
    await resumeAccepting(harness, LATER);
    expect(await advance(harness)).toMatchObject({ outcome: 'parked', reason: 'ambiguous', qualifier: 'accept' });
    expect(requests).toHaveLength(10);
  });

  it('a real failure first seen after a resume still gets its one retry, and a second one goes to the fix round', async () => {
    const harness = await acceptingHarness();
    const requests = await scriptedSlowGate(harness, ['unknown', 'unknown', 'unknown', 'failed', 'failed', 'passed'], { files: ['packages/other/src/x.test.ts'], stored: 'none' });
    for (let run = 0; run < 3; run += 1) {
      expect(await advance(harness)).toMatchObject({ detail: 'slow-gate-infra' });
    }
    expect(await advance(harness)).toMatchObject({ outcome: 'parked', reason: 'ambiguous' });
    await storeSlowPredicate(harness, 3, 'fail', ['packages/other/src/x.test.ts']);
    await resumeAccepting(harness, LATER);
    expect(await advance(harness)).toMatchObject({ step: 'accept', detail: 'slow-gate' });
    expect(await advance(harness)).toMatchObject({ step: 'accept', detail: 'slow-gate' });
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });
    expect(requests).toHaveLength(5);
  });

  it('a definite failure beside a killed command wins over the unknown verdict: owned files go to the fix round, the ownership check is not skipped', async () => {
    // The gate answers `unknown` when a killed command comes before the failed one in declared order, while the
    // run's journal holds the definite failure.
    const owned = await acceptingHarness();
    const ownedRequests = await scriptedSlowGate(owned, ['unknown', 'passed'], { files: ['packages/mine/src/a.test.ts'] });
    expect(await advance(owned)).toMatchObject({ outcome: 'acted', step: 'accept', result: 'completed', reasonCode: 'acceptance-rejected', detail: 'slow-gate' });
    expect(await advance(owned)).toEqual({ outcome: 'entered', state: 'fixing' });
    expect(ownedRequests).toHaveLength(1);

    const far = await acceptingHarness();
    await scriptedSlowGate(far, ['unknown', 'passed'], { files: ['packages/other/src/daemon.test.ts'] });
    expect(await advance(far)).toMatchObject({ detail: 'slow-gate' });
    expect(await advance(far)).toMatchObject({ outcome: 'acted', step: 'accept', reasonCode: 'accepted' });
  });

  it('an answer with no rows after a failed run is infrastructure: it does not re-read the earlier failed run and spend the retry again', async () => {
    const harness = await acceptingHarness();
    // Run 0 stores a definite failure outside the lane; the retry run (journal run 11) answers unknown and stores NO row.
    const requests = await scriptedSlowGate(harness, ['failed', 'unknown', 'passed'], { stored: 'none' });
    await storeSlowPredicate(harness, 0, 'fail', ['packages/other/src/x.test.ts']);
    expect(await advance(harness)).toMatchObject({ result: 'completed', reasonCode: 'acceptance-rejected', detail: 'slow-gate' });
    // The retry run (journal run 11) answers unknown and stores no row: the failed run 10 is not looked at again.
    expect(await advance(harness)).toMatchObject({ result: 'completed', reasonCode: 'acceptance-rejected', detail: 'slow-gate-infra' });
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'accept', result: 'completed', reasonCode: 'accepted' });
    expect(requests).toHaveLength(3);
  });

  it('an infrastructure answer does not use up the retry of a real failure', async () => {
    const harness = await acceptingHarness();
    const requests = await scriptedSlowGate(harness, ['unknown', 'failed', 'passed'], { files: ['packages/other/src/x.test.ts'], stored: 'unknown' });
    await advance(harness);
    await advance(harness);
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'accept', result: 'completed', reasonCode: 'accepted' });
    expect(requests).toHaveLength(3);
  });

  /** Round 1: the fix attempt changed nothing and passed its re-gate; the slow gate had failed at the head in round 0. */
  async function unchangedFixHarness(file: string): Promise<Harness> {
    const harness = await makeHarness(
      runRecord({ round: 1, attemptIds: ['attempt-example-1', 'attempt-fx-1'] }),
      [collectedAttempt(), collectedAttempt({ id: 'attempt-fx-1', kind: 'fix', fixNumber: 1, priorAttemptId: 'attempt-example-1' })],
    );
    await storeSlowPredicate(harness, 0, 'fail', [file]);
    await appendIntent(harness, acceptKey(), null, NOW);
    await appendResult(harness, acceptKey(), 'completed', 'acceptance-rejected', NOW, 'slow-gate');
    const prepare = stepKey({ round: 1, step: 'prepare', seatIndex: 0, attemptOrdinal: 1, head12: null });
    await appendIntent(harness, prepare, 'attempt-fx-1', NOW);
    await appendResult(harness, prepare, 'completed', 'prepared', NOW);
    await conduct(harness, 'accepting', NOW);
    return harness;
  }

  const UNOWNED = 'packages/mine/test/detached.test.ts';
  const resultsOf = async (harness: Harness) =>
    (await harness.runJournal.listForRun(RUN_ID)).filter((entry) => entry.kind === 'result');

  // Each `advance` builds a new use case over the same stores, as a restarted conductor does.
  it('runs the slow gate once more after an unchanged fix round, and records a pass on the second run', async () => {
    const harness = await unchangedFixHarness(UNOWNED);
    const requests = await scriptedSlowGate(harness, ['passed'], { stored: 'none' });
    expect(await advance(harness)).toMatchObject({ step: 'accept', reasonCode: 'accepted', detail: 'passed-on-second-run' });
    expect(requests).toMatchObject([{ attemptId: 'attempt-fx-1', phase: 'slow' }]);
    expect(requests[0]).not.toHaveProperty('gateRun');
    const recorded = await harness.deps.executionJournal!.listJournalEntriesForAttempt('attempt-fx-1');
    expect(recorded.map((entry) => JSON.parse(entry.detail!) as unknown)).toEqual([
      { secondRun: 'started', failedFirst: [{ file: UNOWNED, test: null }] },
      { passedOnSecondRun: true, failedFirst: [{ file: UNOWNED, test: null }] },
    ]);
  });

  it('does not repeat an unowned rerun when a reported file is in the lane diff', async () => {
    const harness = await unchangedFixHarness(UNOWNED);
    wireChangedPaths(harness, [UNOWNED]);
    const requests = await scriptedSlowGate(harness, ['passed'], { stored: 'none' });
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });
    expect(requests).toHaveLength(0);
  });

  it.each([['is unreadable', null], ['is empty', []]] as const)('does not repeat an unowned rerun when the lane diff %s', async (_name, diff) => {
    const harness = await unchangedFixHarness(UNOWNED);
    const diffCalls = wireChangedPaths(harness, diff);
    const requests = await scriptedSlowGate(harness, ['passed'], { stored: 'none' });
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });
    expect(requests).toHaveLength(0);
    expect(diffCalls).toHaveLength(1);
  });

  it('repeats an unowned rerun when the lane diff is readable and names no reported file', async () => {
    const harness = await unchangedFixHarness(UNOWNED);
    wireChangedPaths(harness, ['packages/mine/src/other.ts']);
    const requests = await scriptedSlowGate(harness, ['passed'], { stored: 'none' });
    expect(await advance(harness)).toMatchObject({ step: 'accept', reasonCode: 'accepted', detail: 'passed-on-second-run' });
    expect(requests).toHaveLength(1);
  });

  const startedRecords = async (harness: Harness) =>
    (await harness.deps.executionJournal!.listJournalEntriesForAttempt('attempt-fx-1')).filter((entry) =>
      entry.id.includes(':second-run:'));

  it('never runs it a third time when the second run fails: the head goes on to the fix path', async () => {
    const harness = await unchangedFixHarness(UNOWNED);
    const requests = await scriptedSlowGate(harness, ['failed', 'passed'], { stored: 'none' });
    expect(await advance(harness)).toMatchObject({ step: 'accept', reasonCode: 'acceptance-rejected', detail: 'slow-gate' });
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });
    await conduct(harness, 'accepting', LATER);
    await advance(harness);
    expect(requests).toHaveLength(1);
    expect((await resultsOf(harness)).filter((entry) => entry.reasonCode === 'accepted')).toEqual([]);
  });

  it('records the second run before it starts, and a restart before its result continues the same run', async () => {
    const harness = await unchangedFixHarness(UNOWNED);
    const requests: unknown[] = [];
    const startedAtCall: number[] = [];
    await scriptedSlowGate(harness, [], { stored: 'none' });
    (harness.deps as { evaluateAttemptGate?: unknown }).evaluateAttemptGate = {
      evaluateAttemptGate: async (request: unknown) => {
        requests.push(request);
        startedAtCall.push((await startedRecords(harness)).length);
        return requests.length === 1 ? { verdict: 'pending', jobs: [] } : { verdict: 'passed', results: [], commandIndexes: [] };
      },
    };
    expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'gate-pending' });
    expect(await advance(harness)).toMatchObject({ reasonCode: 'accepted', detail: 'passed-on-second-run' });
    expect(startedAtCall).toEqual([1, 1]);
    for (const request of requests) {
      expect(request).not.toHaveProperty('gateRun');
    }
  });

  it('gives a second run that answers without a verdict no new run number', async () => {
    const harness = await unchangedFixHarness(UNOWNED);
    const requests = await scriptedSlowGate(harness, ['unknown', 'unknown', 'unknown'], { stored: 'none' });
    for (let run = 0; run < 3; run += 1) {
      expect(await advance(harness)).toMatchObject({ reasonCode: 'acceptance-rejected', detail: 'slow-gate-infra' });
    }
    expect(requests).toHaveLength(3);
    for (const request of requests) {
      expect(request).not.toHaveProperty('gateRun');
    }
  });

  const factsContext = (harness: Harness): AdvanceStepContext => {
    (harness.deps as { gatePhases?: boolean }).gatePhases = true;
    (harness.deps as { workOrderRepo?: unknown }).workOrderRepo = { findWorkOrderById: async () => ({ ownedPaths: ['packages/mine/src'] }) };
    return { deps: harness.deps } as unknown as AdvanceStepContext;
  };
  const ROUND_1 = () => runRecord({ round: 1, attemptIds: ['attempt-example-1', 'attempt-fx-1'] });
  const fixLatest = collectedAttempt({ id: 'attempt-fx-1', kind: 'fix', fixNumber: 1, priorAttemptId: 'attempt-example-1' });

  it('is spent once the head has had two slow-gate failures and the retry stored no rows', async () => {
    const harness = await unchangedFixHarness(UNOWNED);
    const retried = acceptKey() + '/retry1';
    await appendIntent(harness, retried, null, NOW);
    await appendResult(harness, retried, 'completed', 'acceptance-rejected', NOW, 'slow-gate');
    const ctx = factsContext(harness);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(await unownedSlowRerunOf(ctx, ROUND_1(), entries, fixLatest)).toBeNull();
    expect(await slowRunKindOf(ctx, ROUND_1(), fixLatest, LATER)).toEqual({ kind: 'spent' });
  });

  const SHELL_TEST = 'tests/ocm-run-refusals.test.sh';

  /** The immediate retry at the same head failed too, naming `files`. */
  async function addFailedRetry(harness: Harness, files: readonly string[]): Promise<void> {
    await storeSlowPredicate(harness, 1, 'fail', files);
    await appendIntent(harness, acceptKey() + '/retry1', null, NOW);
    await appendResult(harness, acceptKey() + '/retry1', 'completed', 'acceptance-rejected', NOW, 'slow-gate');
  }

  it('runs the slow gate once more after an unchanged fix round when the first run and its retry failed in different unowned files', async () => {
    const harness = await unchangedFixHarness(SHELL_TEST);
    await addFailedRetry(harness, [UNOWNED]);
    wireChangedPaths(harness, ['packages/mine/src/other.ts']);
    const requests = await scriptedSlowGate(harness, ['passed'], { stored: 'none' });
    expect(await advance(harness)).toMatchObject({ step: 'accept', reasonCode: 'accepted', detail: 'passed-on-second-run' });
    expect(requests).toMatchObject([{ attemptId: 'attempt-fx-1', phase: 'slow' }]);
    const recorded = await startedRecords(harness);
    expect(JSON.parse(recorded[0]!.detail!)).toEqual({
      secondRun: 'started',
      failedFirst: [{ file: SHELL_TEST, test: null }, { file: UNOWNED, test: null }],
    });
  });

  it('never runs the slow gate a fourth time when the run after two different failures fails too', async () => {
    const harness = await unchangedFixHarness(SHELL_TEST);
    await addFailedRetry(harness, [UNOWNED]);
    const requests = await scriptedSlowGate(harness, ['failed', 'passed'], { stored: 'none' });
    expect(await advance(harness)).toMatchObject({ step: 'accept', reasonCode: 'acceptance-rejected', detail: 'slow-gate' });
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });
    await conduct(harness, 'accepting', LATER);
    await advance(harness);
    expect(requests).toHaveLength(1);
    expect((await resultsOf(harness)).filter((entry) => entry.reasonCode === 'accepted')).toEqual([]);
  });

  const MANY_FILES = Array.from({ length: 12 }, (_, index) => `packages/other/src/many-${String(index)}.test.ts`);
  it.each<[string, string, readonly string[], readonly string[]]>([
    ['the same file failed in both', UNOWNED, [UNOWNED], ['packages/mine/src/other.ts']],
    ['one file failed in both beside another', UNOWNED, [SHELL_TEST, UNOWNED], ['packages/mine/src/other.ts']],
    ['the first failure is in an owned file', 'packages/mine/src/a.test.ts', [UNOWNED], ['packages/mine/src/other.ts']],
    ['the retry failed in an owned file', SHELL_TEST, ['packages/mine/src/a.test.ts'], ['packages/mine/src/other.ts']],
    ['the retry names no file', SHELL_TEST, [], ['packages/mine/src/other.ts']],
    ['the file of the first failure has no known place', 'src/a.test.ts', [UNOWNED], ['packages/mine/src/other.ts']],
    ['the file of the first failure is in the lane diff', SHELL_TEST, [UNOWNED], [SHELL_TEST]],
    ['the file of the retry is in the lane diff', SHELL_TEST, [UNOWNED], [UNOWNED]],
  ])('runs nothing more after two slow-gate failures when %s', async (_name, first, retry, diff) => {
    const harness = await unchangedFixHarness(first);
    await addFailedRetry(harness, retry);
    wireChangedPaths(harness, diff);
    const requests = await scriptedSlowGate(harness, ['passed'], { stored: 'none' });
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });
    expect(requests).toHaveLength(0);
  });

  it('runs nothing more after two slow-gate failures when a run has more failing files than are reported, or names none in the first', async () => {
    const long = await unchangedFixHarness(SHELL_TEST);
    await addFailedRetry(long, MANY_FILES);
    await storeSlowPredicate(long, 1, 'fail', MANY_FILES.map((file) => file.replace('many', 'more')), { index: 2 });
    const longRequests = await scriptedSlowGate(long, ['passed'], { stored: 'none' });
    expect(await advance(long)).toEqual({ outcome: 'entered', state: 'fixing' });
    expect(longRequests).toHaveLength(0);

    const unnamed = await collectingUnchangedHarness({ firstFiles: [] });
    await addFailedRetry(unnamed, [UNOWNED]);
    wireChangedPaths(unnamed, ['packages/mine/src/other.ts']);
    expect(await advance(unnamed)).toMatchObject({ outcome: 'parked', reason: 'gate-unrelated' });
  });

  it.each<[string, (harness: Harness) => Promise<unknown>]>([
    ['the first run holds a row that cannot be read', (harness) => storeSlowPredicate(harness, 0, 'fail', undefined, { index: 2, detail: '{"predicate":' })],
    ['the retry holds a row that cannot be read', (harness) => storeSlowPredicate(harness, 1, 'fail', undefined, { index: 2, detail: '{"predicate":' })],
    ['the file list of the first run is incomplete', (harness) => storeSlowPredicate(harness, 0, 'fail', [SHELL_TEST], { index: 2, truncated: true })],
    ['the lane diff is unreadable', async (harness) => wireChangedPaths(harness, null)],
    ['reading the lane diff throws', async (harness) => wireChangedPaths(harness, 'throw')],
  ])('runs nothing more after two different slow-gate failures when %s', async (_name, spoil) => {
    const harness = await unchangedFixHarness(SHELL_TEST);
    await addFailedRetry(harness, [UNOWNED]);
    wireChangedPaths(harness, ['packages/mine/src/other.ts']);
    await spoil(harness);
    const requests = await scriptedSlowGate(harness, ['passed'], { stored: 'none' });
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });
    expect(requests).toHaveLength(0);
  });

  it.each([0, 1])('owes nothing after two slow-gate failures when run %i stored no row', async (missing) => {
    const harness = await unchangedFixHarness(SHELL_TEST);
    await addFailedRetry(harness, [UNOWNED]);
    const journal = harness.deps.executionJournal!;
    const list = journal.listJournalEntriesForAttempt.bind(journal);
    const ctx = factsContext(harness);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(await unownedSlowRerunOf(ctx, ROUND_1(), entries, fixLatest)).not.toBeNull();
    journal.listJournalEntriesForAttempt = async (id) =>
      (await list(id)).filter((entry) => !entry.id.includes(`/g${String(10 + missing)}:`));
    expect(await unownedSlowRerunOf(ctx, ROUND_1(), entries, fixLatest)).toBeNull();
    expect(await slowRunKindOf(ctx, ROUND_1(), fixLatest, LATER)).toEqual({ kind: 'spent' });
  });

  it('re-gates an unchanged fix round after two slow-gate failures only when they are in different files', async () => {
    const different = await collectingUnchangedHarness({ firstFiles: [SHELL_TEST] });
    await addFailedRetry(different, [UNOWNED]);
    wireChangedPaths(different, ['packages/mine/src/other.ts']);
    expect(await advance(different)).toEqual({ outcome: 'entered', state: 'gating' });

    const same = await collectingUnchangedHarness();
    await addFailedRetry(same, [UNOWNED]);
    wireChangedPaths(same, ['packages/mine/src/other.ts']);
    expect(await advance(same)).toMatchObject({ outcome: 'parked', reason: 'gate-unrelated' });
  });

  it('owes nothing more once the second run was started, before any result of it', async () => {
    const harness = await unchangedFixHarness(UNOWNED);
    const ctx = factsContext(harness);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(await unownedSlowRerunOf(ctx, ROUND_1(), entries, fixLatest)).not.toBeNull();
    expect(await slowRunKindOf(ctx, ROUND_1(), fixLatest, LATER)).toMatchObject({ kind: 'second' });
    expect(await unownedSlowRerunOf(ctx, ROUND_1(), entries, fixLatest)).toBeNull();
  });

  it('writes no pass mark when the accept after a passing second run is rejected', async () => {
    const harness = await unchangedFixHarness(UNOWNED);
    await scriptedSlowGate(harness, ['passed'], { stored: 'none' });
    harness.setReceiptsAnswer({ outcome: 'rejected', reasons: [], blockerDetails: [] } as never);
    expect(await advance(harness)).toMatchObject({ reasonCode: 'acceptance-rejected' });
    const written = await harness.deps.executionJournal!.listJournalEntriesForAttempt('attempt-fx-1');
    expect(written.map((entry) => entry.id).filter((id) => id.includes('second-run'))).toEqual([`attempt-fx-1:accept:second-run:${COMMIT}`]);
  });

  it('neither runs nor accepts when the facts of a second run cannot be read', async () => {
    const harness = await unchangedFixHarness(UNOWNED);
    const requests = await scriptedSlowGate(harness, ['passed'], { stored: 'none' });
    // Readable while the step is chosen, unreadable when the accept asks again.
    let reads = 0;
    (harness.deps as { workOrderRepo?: unknown }).workOrderRepo = {
      findWorkOrderById: async () => {
        reads += 1;
        if (reads > 1) throw new Error('unreadable');
        return { ownedPaths: ['packages/mine/src'] };
      },
    };
    expect(await advance(harness)).toMatchObject({ step: 'accept', result: 'ambiguous', reasonCode: 'acceptance-unknown' });
    expect(requests).toHaveLength(0);
  });

  async function collectingUnchangedHarness(
    options: { readonly runner?: AttemptRecord['runner']; readonly firstFiles?: readonly string[] } = {},
  ): Promise<Harness> {
    const harness = await makeHarness(
      runRecord({ round: 1, attemptIds: ['attempt-example-1', 'attempt-fx-1'] }),
      [
        collectedAttempt(),
        collectedAttempt({
          id: 'attempt-fx-1',
          kind: 'fix',
          fixNumber: 1,
          priorAttemptId: 'attempt-example-1',
          ...(options.runner === undefined ? {} : { runner: options.runner }),
        }),
      ],
    );
    Object.assign(harness.deps, {
      gatePhases: true,
      workOrderRepo: { findWorkOrderById: async () => ({ ownedPaths: ['packages/mine/src'] }) },
      worktreeInspect: {
        inspectWorktree: async () => ({ uncommittedPaths: [], untrackedPaths: [], checkedOutCommit: COMMIT }),
      },
    });
    (harness.deps.artifactPort as { verifyArtifactManifest?: unknown }).verifyArtifactManifest = async () => ({
      outcome: 'sealed',
    });
    await storeSlowPredicate(harness, 0, 'fail', options.firstFiles ?? [UNOWNED], { attemptId: 'attempt-example-1' });
    await appendIntent(harness, acceptKey(), null, NOW);
    await appendResult(harness, acceptKey(), 'completed', 'acceptance-rejected', NOW, 'slow-gate');
    const prepare = stepKey({ round: 1, step: 'prepare', seatIndex: 0, attemptOrdinal: 2, head12: null });
    await appendIntent(harness, prepare, 'attempt-fx-1', NOW);
    await appendResult(harness, prepare, 'completed', 'prepared', NOW);
    await conduct(harness, 'collecting', NOW);
    return harness;
  }

  function patchFirstAttempt(
    harness: Harness,
    change: (stored: AttemptRecord) => AttemptRecord | null,
    options: { readonly once?: boolean } = {},
  ): void {
    const repo = harness.deps.attemptRepo;
    const find = repo.findAttemptById.bind(repo);
    let calls = 0;
    repo.findAttemptById = async (id) => {
      if (id === 'attempt-example-1') {
        calls += 1;
      }
      const stored = await find(id);
      if (id !== 'attempt-example-1' || stored === null) {
        return stored;
      }
      return options.once === true && calls > 1 ? stored : change(stored);
    };
  }

  it('does not re-gate an unchanged fix round for an unowned slow-gate failure when the lane diff is unreadable or includes a reported file', async () => {
    const unreadable: readonly [string, (harness: Harness) => Promise<void>][] = [
      ['null', async (harness) => { wireChangedPaths(harness, null); }],
      ['empty', async (harness) => { wireChangedPaths(harness, []); }],
      ['throwing', async (harness) => { wireChangedPaths(harness, 'throw'); }],
      ['unscreened path', async (harness) => { wireChangedPaths(harness, ['../escape.ts']); }],
      ['sparse array', async (harness) => {
        wireChangedPaths(harness, Object.assign(new Array<string>(2), { 0: 'packages/mine/src/other.ts' }));
      }],
      ['too many paths', async (harness) => {
        wireChangedPaths(harness, Array.from({ length: 10_001 }, (_, index) => `docs/${String(index)}.md`));
      }],
      ['missing first attempt', async (harness) => {
        wireChangedPaths(harness, ['packages/mine/src/other.ts']);
        patchFirstAttempt(harness, () => null, { once: true });
      }],
      ['mismatched first attempt', async (harness) => {
        wireChangedPaths(harness, ['packages/mine/src/other.ts']);
        patchFirstAttempt(harness, (stored) => ({ ...stored, id: 'attempt-example-9' }), { once: true });
      }],
      ['short first base commit', async (harness) => {
        wireChangedPaths(harness, ['packages/mine/src/other.ts']);
        patchFirstAttempt(harness, (stored) => ({ ...stored, baseCommit: 'abc' }));
      }],
      ['reported file in diff', async (harness) => { wireChangedPaths(harness, [UNOWNED]); }],
      ['diff naming both files', async (harness) => {
        wireChangedPaths(harness, ['packages/mine/src/other.ts', UNOWNED]);
      }],
    ];
    for (const [name, wire] of unreadable) {
      const harness = await collectingUnchangedHarness();
      await wire(harness);
      const result = await advance(harness);
      expect(result, name).not.toEqual({ outcome: 'entered', state: 'gating' });
      expect(result, name).toMatchObject({ outcome: 'parked', qualifier: null });
    }

    const noRunner = await collectingUnchangedHarness({ runner: null });
    wireChangedPaths(noRunner, ['packages/mine/src/other.ts']);
    const noRunnerResult = await advance(noRunner);
    expect(noRunnerResult).not.toEqual({ outcome: 'entered', state: 'gating' });
    expect(noRunnerResult).toMatchObject({ outcome: 'parked', qualifier: null });
  });

  it('re-gates an unchanged fix round for an unowned slow-gate failure when the lane diff is readable and excludes every reported file', async () => {
    const readable: readonly (readonly string[])[] = [
      ['packages/mine/src/other.ts'],
      Array.from({ length: 10_000 }, (_, index) => `docs/${String(index)}.md`),
    ];
    for (const diff of readable) {
      const harness = await collectingUnchangedHarness();
      const calls = wireChangedPaths(harness, diff);
      expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'gating' });
      expect(calls).toHaveLength(1);
    }
  });

  it('re-gates an unchanged fix round for an unowned slow-gate failure when the artifact port has no lane-diff reader', async () => {
    // A port that cannot read the lane diff says nothing about it, so no reported file can be shown to be the lane's
    // own change: the re-gate stands, as the slow-gate retry does when the diff is not wired either.
    const harness = await collectingUnchangedHarness();
    expect((harness.deps.artifactPort as { readChangedPaths?: unknown }).readChangedPaths).toBeUndefined();
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'gating' });
  });

  it('gives no second run when the latest attempt records no head', async () => {
    const harness = await unchangedFixHarness(UNOWNED);
    const latest = { ...collectedAttempt({ id: 'attempt-fx-1', kind: 'fix', priorAttemptId: 'attempt-example-1' }), artifacts: null };
    const entries = await harness.runJournal.listForRun(RUN_ID);
    const ctx = { deps: { ...harness.deps, gatePhases: true, workOrderRepo: { findWorkOrderById: async () => ({ ownedPaths: ['packages/mine/src'] }) } } } as unknown as AdvanceStepContext;
    expect(await unownedSlowRerunOf(ctx, runRecord({ round: 1, attemptIds: ['attempt-example-1', 'attempt-fx-1'] }), entries, latest)).toBeNull();
  });

  // Collect, fast gate and accept, with the real acceptance use case over a faked command runner. The two reviews
  // between the gate and the accept are not part of it: the test moves the run to `accepting` itself.
  async function realGate(secondRun: 'passes' | 'fails') {
    const PROSE = '# brief\n';
    const raw = JSON.stringify({
      baseCommit: COMMIT,
      acceptanceSpec: {
        commitRequired: true,
        diffCheck: true,
        commands: [{ argv: ['corepack', 'yarn', 'build'] }, { argv: ['corepack', 'yarn', 'test'] }],
      },
      acceptanceChecks: ['build', 'test'],
      allowedPathPrefixes: ['packages'],
      ownedPaths: ['packages/mine/src'],
    });
    const attempt = (overrides: Partial<AttemptRecord> = {}) =>
      collectedAttempt({ briefDigest: simpleDeterministicHexDigest(PROSE + '\n' + raw), ...overrides });
    const fx1 = attempt({ id: 'attempt-fx-1', kind: 'fix', fixNumber: 1, priorAttemptId: 'attempt-example-1' });
    const fx2 = attempt({ id: 'attempt-fx-2', kind: 'fix', fixNumber: 2, priorAttemptId: 'attempt-fx-1' });
    const harness = await makeHarness(
      runRecord({ round: 2, attemptIds: ['attempt-example-1', 'attempt-fx-1', 'attempt-fx-2'], cursors: { 'first-pass': 0, fix: 0, review: null } }),
      [attempt(), fx1, fx2],
    );
    let testRuns = 0;
    const answer = (stdout = '', exitCode = 0) => ({ exitCode, signal: null, stdout, stderr: '' });
    const executor = {
      run: async (argv: readonly string[]) => {
        if (argv.includes('rev-parse')) return answer(COMMIT + '\n');
        if (argv.includes('rev-list')) return answer('1\n');
        if (argv.join(' ').includes('yarn test')) {
          testRuns += 1;
          return testRuns === 1 || (secondRun === 'fails' && testRuns === 2)
            ? answer(' FAIL  packages/mine/test/detached.test.ts > detached > stays\n', 1)
            : answer();
        }
        return answer();
      },
    };
    const workOrderRepo = { findWorkOrderById: async () => ({ ownedPaths: ['packages/mine/src'] }) };
    const artifactPort = {
      ...harness.deps.artifactPort,
      verifyArtifactManifest: async () => ({ outcome: 'sealed' }) as never,
      readBriefFile: async () => PROSE,
      readBriefManifest: async () => raw,
      readChangedPaths: async () => ['packages/mine/src/other.ts'],
    };
    const acceptance = new RequestAttemptAcceptanceUseCase({
      attemptRepo: harness.attemptRepo,
      workOrderRepo,
      artifactPort,
      journal: harness.deps.executionJournal,
      gatePhases: true,
      gatePredicates: new GatePredicateAdapter({
        executorForRecordedHost: () => ({ ok: true, executor }),
        laneDiffCheckFor: () => ({ checkLaneDiff: async () => ({ outcome: 'clean' }) }),
        nowMs: () => 0,
      }),
    } as unknown as RequestAttemptAcceptanceDependencies);
    Object.assign(harness.deps, {
      gatePhases: true,
      artifactPort,
      workOrderRepo,
      evaluateAttemptGate: acceptance,
      worktreeInspect: { inspectWorktree: async () => ({ uncommittedPaths: [], untrackedPaths: [], checkedOutCommit: COMMIT }) },
    });
    // Round 1: the slow gate fails in one unowned test.
    for (const phase of ['fast', 'slow'] as const) {
      await acceptance.evaluateAttemptGate({ attemptId: 'attempt-fx-1', candidateHeadSha: COMMIT, phase });
    }
    const rejected = stepKey({ round: 1, step: 'accept', seatIndex: 0, attemptOrdinal: null, head12: HEAD12 });
    await appendIntent(harness, rejected, null, NOW);
    await appendResult(harness, rejected, 'completed', 'acceptance-rejected', NOW, 'slow-gate');
    // Round 2 changed nothing and is collected.
    const prepare = stepKey({ round: 2, step: 'prepare', seatIndex: 0, attemptOrdinal: 2, head12: null });
    await appendIntent(harness, prepare, 'attempt-fx-2', NOW);
    await appendResult(harness, prepare, 'completed', 'prepared', NOW);
    await conduct(harness, 'collecting', NOW);
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'gating' });
    expect(await advance(harness)).toMatchObject({ step: 'gate', reasonCode: 'gate-passed' });
    await conduct(harness, 'accepting', LATER);
    // A later fix attempt that changed nothing, with an accept intent left open at the same head.
    const laterAttempt = async (overrides: Partial<AttemptRecord> = {}) => {
      const fx3 = attempt({ id: 'attempt-fx-3', kind: 'fix', fixNumber: 3, priorAttemptId: 'attempt-fx-2', ...overrides });
      await harness.attemptRepo.saveAttempt(fx3);
      const current = (await harness.runRepo.get(RUN_ID))!;
      const saved = await harness.runRepo.save(
        { ...current, parked: null, attemptIds: [...current.attemptIds, fx3.id], revision: current.revision + 1 },
        { holderId: HOLDER, fence: 1, nowIso: LATER },
      );
      expect(saved.outcome).toBe('saved');
      const open = stepKey({ round: 2, step: 'accept', seatIndex: 0, attemptOrdinal: null, head12: HEAD12 }) + '/retry2';
      await appendIntent(harness, open, null, LATER);
    };
    return { harness, testRuns: () => testRuns, laterAttempt, raw, prose: PROSE };
  }

  it('from collect to accept: a second run that passes is accepted with the mark', async () => {
    const { harness, testRuns } = await realGate('passes');
    expect(await advance(harness)).toMatchObject({ reasonCode: 'accepted', detail: 'passed-on-second-run' });
    expect(testRuns()).toBe(2);
  });

  it('from collect to accept: a second failure parks the run, never accepted', async () => {
    const { harness, testRuns } = await realGate('fails');
    expect(await advance(harness)).toMatchObject({ reasonCode: 'acceptance-rejected', detail: 'slow-gate' });
    expect(await advance(harness)).toMatchObject({ outcome: 'parked', reason: 'gate-unrelated' });
    expect(testRuns()).toBe(2);
    expect((await resultsOf(harness)).filter((entry) => entry.reasonCode === 'accepted')).toEqual([]);
  });

  it('a later attempt at a head that passed on the second run reuses that result and keeps the mark', async () => {
    const { harness, testRuns, laterAttempt } = await realGate('passes');
    await advance(harness);
    const recorded: { attemptId: string; receipts: readonly { procedureName: string; result: string }[] }[] = [];
    Object.assign(harness.deps, {
      reviewAssessment: { openReviewAssessment: async () => ({ outcome: 'open' }) },
      gateReceipts: {
        recordGateReceipts: async (request: (typeof recorded)[number]) => {
          recorded.push(request);
          return { outcome: 'recorded', count: request.receipts.length };
        },
      },
    });
    await laterAttempt({ runner: { ...collectedAttempt().runner!, model: 'model-example-1' } });
    expect(await advance(harness)).toMatchObject({ reasonCode: 'accepted', detail: 'passed-on-second-run' });
    expect(testRuns()).toBe(2);
    expect(recorded).toMatchObject([{ attemptId: 'attempt-fx-3', receipts: [{ procedureName: 'test', result: 'pass' }] }]);
    const marks = await harness.deps.executionJournal!.listJournalEntriesForAttempt('attempt-fx-3');
    expect(JSON.parse(marks.find((entry) => entry.id.includes(':second-run-pass:'))!.detail!)).toEqual({
      passedOnSecondRun: true,
      failedFirst: [{ file: 'packages/mine/test/detached.test.ts', test: null }],
    });
  });

  it('does not reuse the second-run pass for a later attempt with other checks', async () => {
    const { harness, testRuns, laterAttempt, raw, prose } = await realGate('passes');
    await advance(harness);
    const other = raw.replace('"test"]', '"test-other"]');
    expect(other).not.toBe(raw);
    (harness.deps.artifactPort as { readBriefManifest: unknown }).readBriefManifest = async (_worktree: string, path?: string) =>
      path?.includes('other') === true ? other : raw;
    await laterAttempt({ briefPackagePath: '.lane/other', briefDigest: simpleDeterministicHexDigest(prose + '\n' + other) });
    expect(await advance(harness)).toMatchObject({ result: 'ambiguous', reasonCode: 'acceptance-unknown' });
    expect(testRuns()).toBe(2);
  });

  it('an open accept intent on a later attempt at a head with both results used up runs nothing and accepts nothing', async () => {
    const { harness, testRuns, laterAttempt } = await realGate('fails');
    expect(await advance(harness)).toMatchObject({ reasonCode: 'acceptance-rejected', detail: 'slow-gate' });
    await laterAttempt();
    expect(await advance(harness)).toMatchObject({ step: 'accept', reasonCode: 'acceptance-rejected', detail: 'slow-gate' });
    expect(testRuns()).toBe(2);
    expect((await resultsOf(harness)).filter((entry) => entry.reasonCode === 'accepted')).toEqual([]);
    expect(harness.receiptsRequests).toEqual([]);
  });

  it('gives no second run to a failure in an owned file', async () => {
    const harness = await unchangedFixHarness('packages/mine/src/a.test.ts');
    const requests = await scriptedSlowGate(harness, ['passed'], { stored: 'none' });
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });
    expect(requests).toHaveLength(0);
  });

  it('parks a slow-gate failure at round 2 instead of starting another fix round', async () => {
    const harness = await makeHarness(
      runRecord({ round: 2, attemptIds: ['attempt-example-1', 'attempt-example-2', 'attempt-example-3'], cursors: { 'first-pass': 0, fix: 0, review: null } }),
      [collectedAttempt({ id: 'attempt-example-3', kind: 'fix', fixNumber: 2, priorAttemptId: 'attempt-example-2' })],
    );
    await conduct(harness, 'accepting', NOW);
    wireGate(harness, { verdict: 'failed', reason: 'slow failed', results: [], commandIndexes: [1] });
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'accept', reasonCode: 'acceptance-rejected', detail: 'slow-gate' });
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'blocker-after-round-2', qualifier: null });
  });
});

describe('AdvanceLaneRunUseCase: the test suites taken from the pull request\'s CI', () => {
  const PROSE = '# brief\n';
  const MANIFEST = {
    acceptanceSpec: {
      commands: [
        { argv: ['yarn', 'build'] },
        { argv: ['yarn', 'test'] },
        { argv: ['node', 'scripts/check-duplication.mjs'] },
        { argv: ['yarn', 'test:e2e'] },
      ],
    },
    acceptanceChecks: ['build', 'test', 'duplication', 'e2e'],
  };
  const RAW = JSON.stringify(MANIFEST);
  type Verdict = Awaited<ReturnType<NonNullable<AdvanceLaneRunDependencies['evaluateAttemptGate']>['evaluateAttemptGate']>>;
  const gateKey = (): string => stepKey({ round: 0, step: 'gate' as never, seatIndex: 0, attemptOrdinal: null, head12: HEAD12 });

  /** A run whose first gate recorded `pin`, in `state`, with the gate answering `answers` in turn. */
  async function ciHarness(
    options: { readonly pin?: string | null; readonly raw?: string; readonly answers?: readonly Verdict[]; readonly record?: Record<string, unknown> } = {},
  ): Promise<{ harness: Harness; gate: unknown[] }> {
    const attempt = collectedAttempt({ briefDigest: simpleDeterministicHexDigest(PROSE + '\n' + RAW) });
    const harness = await makeHarness(runRecord(options.record ?? {}), [attempt]);
    const gate: unknown[] = [];
    const queue = [...(options.answers ?? [])];
    Object.assign(harness.deps, {
      gatePhases: true,
      artifactPort: {
        ...harness.deps.artifactPort,
        readBriefFile: async () => PROSE,
        readBriefManifest: async () => options.raw ?? RAW,
      },
      workOrderRepo: { findWorkOrderById: async () => ({ repository: 'https://github.com/martinkrakowski/fleet-v2', ownedPaths: ['packages/mine/src'] }) },
      evaluateAttemptGate: {
        evaluateAttemptGate: async (request: unknown) => {
          gate.push(request);
          return queue.shift() ?? { verdict: 'passed', results: [], commandIndexes: [1, 3] };
        },
      },
    });
    await appendIntent(harness, gateKey(), options.pin === undefined ? 'suites-in-ci' : options.pin, NOW);
    await appendResult(harness, gateKey(), 'completed', 'gate-passed', NOW, 'phased');
    await conduct(harness, 'accepting', NOW);
    return { harness, gate };
  }

  /** The head passed everything but its suites and its pull request is open. */
  async function onPullRequest(answers: readonly Verdict[]): Promise<{ harness: Harness; gate: unknown[] }> {
    const made = await ciHarness({ answers, record: { prNumber: 7 } });
    expect(await advance(made.harness)).toMatchObject({ step: 'accept', reasonCode: 'acceptance-rejected', detail: 'ci-owed' });
    expect(await advance(made.harness)).toEqual({ outcome: 'entered', state: 'pushing' });
    expect(await advance(made.harness)).toEqual({ outcome: 'entered', state: 'watching-ci' });
    expect(await advance(made.harness)).toEqual({ outcome: 'entered', state: 'accepting' });
    return made;
  }

  it('goes to the pull request with only the suites\' checks open, and records no acceptance', async () => {
    const { harness, gate } = await ciHarness();
    expect(await advance(harness)).toEqual({
      outcome: 'acted', step: 'accept', key: acceptKey(), result: 'completed', reasonCode: 'acceptance-rejected', detail: 'ci-owed',
    });
    expect(gate).toEqual([]);
    expect(harness.receiptsRequests).toMatchObject([{ candidateHeadSha: COMMIT, deferredChecks: ['test', 'e2e'] }]);
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'opening-pr' });
  });

  it('on the pull request it asks CI, assesses every check, and only then goes on towards the merge', async () => {
    const { harness, gate } = await onPullRequest([{ verdict: 'pending', reason: 'CI is running' }]);
    expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'gate-pending' });
    expect(await advance(harness)).toMatchObject({ step: 'accept', result: 'completed', reasonCode: 'accepted' });
    expect(gate).toMatchObject([{ phase: 'slow', slowInCi: true, candidateHeadSha: COMMIT }, { phase: 'slow', slowInCi: true }]);
    expect(harness.receiptsRequests).toHaveLength(2);
    expect(harness.receiptsRequests[1]).not.toHaveProperty('deferredChecks');
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'pushing' });
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'watching-ci' });
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'merging' });
  });

  it.each([[true], [false]])('while a credit hold is on, a green CI accepts nothing and starts nothing (CI already asked: %s); after it the run goes on', async (asked) => {
    const { harness, gate } = await onPullRequest(asked ? [{ verdict: 'pending', reason: 'CI is running' }] : []);
    if (asked) {
      expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'gate-pending' });
    }
    const before = { asked: gate.length, entries: (await harness.runJournal.listForRun(RUN_ID)).length, assessed: harness.receiptsRequests.length };
    // CI is green from here on.
    for (let pass = 0; pass < 2; pass += 1) {
      expect(await advance(harness, { halted: true, creditHold: true })).toEqual({ outcome: 'waiting', reason: 'halted' });
    }
    expect({ asked: gate.length, entries: (await harness.runJournal.listForRun(RUN_ID)).length, assessed: harness.receiptsRequests.length }).toEqual(before);
    expect(await advance(harness)).toMatchObject({ step: 'accept', reasonCode: 'accepted' });
  });

  it.each([
    ['a halt', async () => true],
    ['a halt marker that cannot be read', async () => Promise.reject(new Error('unreadable'))],
  ])('%s that begins while the green CI is read accepts nothing; after it the run goes on', async (_name, haltedAfterRead) => {
    const { harness } = await onPullRequest([]);
    const gate = harness.deps.evaluateAttemptGate!;
    let read = false;
    Object.assign(harness.deps, {
      evaluateAttemptGate: {
        evaluateAttemptGate: async (request: Parameters<typeof gate.evaluateAttemptGate>[0]) => {
          const verdict = await gate.evaluateAttemptGate(request);
          read = true;
          return verdict;
        },
      },
    });
    const haltedNow = async (): Promise<boolean> => (read ? await haltedAfterRead() : false);
    const accepted = async () => (await harness.runJournal.listForRun(RUN_ID)).filter((entry) => entry.reasonCode === 'accepted');
    expect(await advance(harness, { haltedNow })).toEqual({ outcome: 'waiting', reason: 'halted' });
    expect(read).toBe(true);
    expect(await advance(harness, { halted: true, creditHold: true, haltedNow })).toEqual({ outcome: 'waiting', reason: 'halted' });
    expect(await accepted()).toHaveLength(0);
    expect(await advance(harness, { haltedNow: async () => false })).toMatchObject({ step: 'accept', reasonCode: 'accepted' });
    expect(await accepted()).toHaveLength(1);
  });

  it('refuses a request whose halt reader is not a function', async () => {
    const { harness } = await onPullRequest([]);
    expect(await advance(harness, { haltedNow: true })).toEqual({ outcome: 'refused', reason: 'invalid-request' });
  });

  it('refuses a request whose reader of the current time is not a function', async () => {
    const { harness } = await onPullRequest([]);
    expect(await advance(harness, { currentNowIso: NOW })).toEqual({ outcome: 'refused', reason: 'invalid-request' });
  });

  it('while a credit hold is on, a head owed to CI does not leave for its pull request, nor an accepted one for the merge', async () => {
    const owed = await ciHarness();
    expect(await advance(owed.harness)).toMatchObject({ detail: 'ci-owed' });
    expect(await advance(owed.harness, { halted: true, creditHold: true })).toEqual({ outcome: 'waiting', reason: 'halted' });
    const { harness } = await onPullRequest([]);
    expect(await advance(harness)).toMatchObject({ reasonCode: 'accepted' });
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'pushing' });
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'watching-ci' });
    expect(await advance(harness, { halted: true, creditHold: true })).toEqual({ outcome: 'waiting', reason: 'halted' });
  });

  it('a red CI goes to a fix round with the slow gate detail and is not asked again', async () => {
    const { harness, gate } = await onPullRequest([{ verdict: 'failed', reason: 'yarn test fail', results: [], commandIndexes: [1] }]);
    // A failure outside the lane's files: the one a local gate runs again.
    await storeSlowPredicate(harness, 0, 'fail', ['packages/other/src/daemon.test.ts']);
    expect(await advance(harness)).toMatchObject({ step: 'accept', reasonCode: 'acceptance-rejected', detail: 'slow-gate' });
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'fixing' });
    expect(gate).toHaveLength(1);
  });

  it('CI that never answers is asked a bounded number of times, then the run parks; a resume asks once more', async () => {
    const none: Verdict = { verdict: 'unknown', reason: 'no answer in time' };
    const { harness, gate } = await onPullRequest([none, none, none]);
    for (let asked = 0; asked < 3; asked += 1) {
      expect(await advance(harness)).toMatchObject({ step: 'accept', reasonCode: 'acceptance-rejected', detail: 'slow-gate-infra' });
    }
    expect(await advance(harness)).toMatchObject({ outcome: 'parked', reason: 'ambiguous' });
    expect(gate).toHaveLength(3);
    await resumeAccepting(harness, LATER);
    expect(await advance(harness)).toMatchObject({ step: 'accept', reasonCode: 'accepted' });
  });

  it('a run resumed before it reached its pull request goes there first and does not ask CI', async () => {
    const { harness, gate } = await ciHarness();
    expect(await advance(harness)).toMatchObject({ detail: 'ci-owed' });
    await conduct(harness, 'opening-pr', LATER);
    await conduct(harness, 'accepting', LATER);
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'opening-pr' });
    expect(gate).toEqual([]);
  });

  it('a review finding still blocks before the pull request', async () => {
    const { harness } = await ciHarness();
    harness.setReceiptsAnswer({ outcome: 'rejected', reason: BLOCKER_TEXT });
    expect(await advance(harness)).toMatchObject({ reasonCode: 'acceptance-rejected' });
    expect(await advance(harness)).toMatchObject({ outcome: 'parked', reason: 'acceptance-rejected' });
  });

  it('a brief that does not match its recorded digest sends nothing to a pull request', async () => {
    const { harness } = await ciHarness({ raw: JSON.stringify({ ...MANIFEST, acceptanceChecks: ['build', 'x', 'y', 'z'] }) });
    expect(await advance(harness)).toMatchObject({ result: 'ambiguous', reasonCode: 'acceptance-unknown' });
    expect(harness.receiptsRequests).toEqual([]);
  });

  it('the first gate decides for the whole run: a started run keeps its mode whatever the setting says', async () => {
    const local = await ciHarness({ pin: null });
    Object.assign(local.harness.deps, { slowSuitesInCi: true });
    expect(await advance(local.harness)).toMatchObject({ reasonCode: 'accepted' });
    expect(local.gate).toEqual([{ attemptId: 'attempt-example-1', candidateHeadSha: COMMIT, phase: 'slow', allowPending: true }]);

    const ci = await ciHarness();
    Object.assign(ci.harness.deps, { slowSuitesInCi: false });
    expect(await advance(ci.harness)).toMatchObject({ detail: 'ci-owed' });
  });

  it.each([
    ['this platform\'s repository with the setting on', true, 'https://github.com/martinkrakowski/fleet-v2', true],
    ['another repository', true, 'https://github.com/example/other', false],
    ['the setting off', false, 'https://github.com/martinkrakowski/fleet-v2', false],
  ])('the first gate records the choice: %s', async (_name, on, repository, expected) => {
    const harness = await makeHarness(runRecord(), [collectedAttempt()]);
    const requests: unknown[] = [];
    Object.assign(harness.deps, {
      gatePhases: true,
      slowSuitesInCi: on,
      artifactPort: { ...harness.deps.artifactPort, verifyArtifactManifest: async () => ({ outcome: 'sealed' }) as never },
      workOrderRepo: { findWorkOrderById: async () => ({ repository, ownedPaths: [] }) },
      evaluateAttemptGate: {
        evaluateAttemptGate: async (request: unknown) => {
          requests.push(request);
          return { verdict: 'pending', reason: 'running' };
        },
      },
    });
    await conduct(harness, 'gating', NOW);
    expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'gate-pending' });
    expect(requests).toHaveLength(1);
    expect((requests[0] as { slowInCi?: boolean }).slowInCi).toBe(expected ? true : undefined);
    const intents = (await harness.runJournal.listForRun(RUN_ID)).filter((entry) => entry.kind === 'intent');
    expect(intents.map((entry) => entry.mintedId)).toEqual([expected ? 'suites-in-ci' : null]);
  });
});
