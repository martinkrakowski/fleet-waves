/**
 * Unit tests for K6-6: the conductor's `act open-pr` and `act push` under
 * conductor push grants (`ConductorForgeGrantPort`) through
 * `ExecuteAuthorizedForgeActionPort`, with the PR title and body rendered from
 * records only (`renderPrBody`, the frozen D7 notes). Both steps are one-way:
 * their reconciles read the forge, never re-send. Every store is in-memory;
 * no forge, no subprocess, no network.
 */

import { describe, expect, it } from 'vitest';

import type { AttemptRecord, CollectedAttemptArtifacts, WorkOrderRecord } from '../../../domain/execution-records.js';
import type { AttemptRepositoryPort } from '../../ports/out/AttemptRepositoryPort.out-port.js';
import { LaneRun } from '../../../domain/entities/LaneRun.js';
import { withMergeTrainCode } from '../../../domain/merge-train-candidate.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { buildLaneRunStepKey, parseLaneRunKey } from '../../../domain/lane-run-keys.js';
import { laneRunConductEntry, laneRunIntentEntry, laneRunResultEntry } from '../../../domain/lane-run-step-facts.js';
import type {
  AcceptanceAssessmentResult,
  AcceptanceReceiptsResult,
} from '../../ports/out/AcceptanceAssessmentPort.out-port.js';
import type { ReviewRequestFinding } from '../../ports/out/ReviewRequestPort.out-port.js';
import type {
  ConductorForgeGrantRequest,
  ConductorForgeGrantResult,
} from '../../ports/out/ConductorForgeGrantPort.out-port.js';
import type {
  ExecuteAuthorizedForgeActionRequest,
  ExecuteAuthorizedForgeActionResult,
} from '../../ports/in/ExecuteAuthorizedForgeActionPort.in-port.js';
import type { ReadPullRequestRequest, ReadPullRequestResult } from '../../ports/out/ForgeReadPort.out-port.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { parsePullRequestView } from '../../../infrastructure/adapters/ForgeReadAdapter.adapter.js';
import { AdvanceLaneRunUseCase } from '../AdvanceLaneRunUseCase.use-case.js';
import type { AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';
import { ResumeLaneRunUseCase } from '../ResumeLaneRunUseCase.use-case.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-10-27T10:00:00.000Z';
const LATER = '2026-10-27T10:01:00.000Z';
const LEASE_UNTIL = '2026-10-27T10:05:00.000Z';
const HOLDER = 'driver';
const COMMIT = 'a'.repeat(40);
const MOVED_COMMIT = 'b'.repeat(40);
const HEAD12 = 'a'.repeat(12);
const WORKTREE = '/tmp/opencode/wo-example-1/wt-example-1';
const PROJECT_ID = 'project-example';
const WORK_ORDER_ID = 'wo-example-1';
const GRANT_ID = 'grant-conductor-example-1';
const DECISION_REVISION = 'policy:conductor@0123456789ab';
const RECEIPT_ID = 'rcp-example-1';
const FORGE_REASON = 'forge smoke example 1';
const HARD_TO_UNDO = 'hard-to-undo text example 1';
const ASSUMPTIONS = 'assumptions text example 1';
const CHALLENGE_THIS = 'challenge this text example 1';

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

const DEFAULT_MANIFEST = {
  stepLimit: 100,
  timeLimitSeconds: 2700,
  expectedArtifacts: [],
  prNotes: {
    hardToUndo: HARD_TO_UNDO,
    assumptions: ASSUMPTIONS,
    challengeThis: CHALLENGE_THIS,
  },
};

// SEC-5b: the open-PR read of the frozen manifest is digest-verified, so the
// attempt's recorded `briefDigest` is the digest of the frozen prose and the
// frozen manifest, frozen together.
const PROSE = '# brief\n';
const SHA = simpleDeterministicHexDigest(PROSE + '\n' + JSON.stringify(DEFAULT_MANIFEST));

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
  readonly step: 'prepare' | 'accept' | 'open-pr' | 'push';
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

function openPrKey(): string {
  return stepKey({ round: 0, step: 'open-pr', seatIndex: 0, attemptOrdinal: null, head12: HEAD12 });
}

function pushKey(): string {
  return stepKey({ round: 0, step: 'push', seatIndex: 0, attemptOrdinal: null, head12: HEAD12 });
}

interface Harness {
  readonly runRepo: LaneRunRepositoryAdapter;
  readonly runJournal: LaneRunJournalAdapter;
  readonly attemptRepo: AttemptRepositoryAdapter;
  readonly grantRequests: readonly ConductorForgeGrantRequest[];
  readonly forgeRequests: readonly ExecuteAuthorizedForgeActionRequest[];
  readonly forgeReadRequests: readonly ReadPullRequestRequest[];
  readonly portCalls: readonly string[];
  readonly deps: AdvanceLaneRunDependencies;
  setManifest(json: string | null): Promise<void>;
  setChangedManifestOnDisk(json: string | null): void;
  setAcceptanceAnswer(answer: AcceptanceAssessmentResult | 'throw'): void;
  setReceiptsAnswer(answer: AcceptanceReceiptsResult | 'throw'): void;
  setGrantAnswer(answer: ConductorForgeGrantResult | 'throw'): void;
  setForgeAnswer(answer: ExecuteAuthorizedForgeActionResult | 'throw'): void;
  setForgeReadAnswer(answer: ReadPullRequestResult | 'throw'): void;
  setWorkOrderNull(nullIt: boolean): void;
  setWorkOrder(extra: Partial<WorkOrderRecord>): void;
}

interface HarnessOptions {
  readonly wireGrant?: boolean;
  readonly wireForge?: boolean;
  readonly wireAcceptance?: boolean;
  readonly wireWorkOrder?: boolean;
  readonly wireForgeRead?: boolean;
}

type FoundPullRequest = Extract<ReadPullRequestResult, { outcome: 'found' }>['pullRequest'];

/** A found open pull request at the collected head on `main`; an override changes the one field a case is about. */
function pullRequestAtHead(overrides: Partial<FoundPullRequest> = {}): ReadPullRequestResult {
  return {
    outcome: 'found',
    pullRequest: {
      number: 7,
      state: 'open',
      mergeState: 'clean',
      headSha: COMMIT,
      headRef: 'wt-example-1',
      isCrossRepository: false,
      headRepositoryOwner: 'example-owner',
      baseRef: 'main',
      mergedAtIso: null,
      closedAtIso: null,
      mergeCommitSha: null,
      ...overrides,
    },
  };
}

function openPullRequestAtHead(number: number): ReadPullRequestResult {
  return pullRequestAtHead({ number });
}

/** One `gh pr view` answer for the open pull request at the head; an `undefined` override leaves the field out. */
function pullRequestView(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    number: 7,
    state: 'OPEN',
    headRefOid: COMMIT,
    headRefName: 'wt-example-1',
    baseRefName: 'main',
    mergedAt: null,
    closedAt: null,
    mergeCommit: null,
    mergeStateStatus: 'CLEAN',
    isCrossRepository: false,
    headRepositoryOwner: { login: 'example-owner' },
    ...overrides,
  });
}

const BRANCH_REF = { kind: 'branch', branchName: 'wt-example-1' } as const;

async function makeHarness(
  record: LaneRunRecord,
  attempts: readonly AttemptRecord[],
  options: HarnessOptions = {},
): Promise<Harness> {
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attemptRepo = new AttemptRepositoryAdapter();
  const executionJournal = new ExecutionJournalAdapter();
  const grantRequests: ConductorForgeGrantRequest[] = [];
  const forgeRequests: ExecuteAuthorizedForgeActionRequest[] = [];
  const forgeReadRequests: ReadPullRequestRequest[] = [];
  const portCalls: string[] = [];
  let manifestJson: string | null = JSON.stringify(DEFAULT_MANIFEST);
  let acceptanceAnswer: AcceptanceAssessmentResult | 'throw' = {
    outcome: 'accepted',
    receiptId: RECEIPT_ID,
    assessedHeadSha: COMMIT,
  };
  let receiptsAnswer: AcceptanceReceiptsResult | 'throw' = {
    outcome: 'passed',
    receiptsId: RECEIPT_ID,
    assessedHeadSha: COMMIT,
  };
  let grantAnswer: ConductorForgeGrantResult | 'throw' = {
    outcome: 'issued',
    grantId: GRANT_ID,
    decisionRevision: DECISION_REVISION,
  };
  let forgeAnswer: ExecuteAuthorizedForgeActionResult | 'throw' = {
    outcome: 'executed',
    pullRequestNumber: 7,
    headSha: COMMIT,
  };
  let forgeReadAnswer: ReadPullRequestResult | 'throw' = { outcome: 'not-found' };
  let workOrderNull = false;
  let workOrderExtra: Partial<WorkOrderRecord> = {};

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
      readBriefManifest: async () => manifestJson,
      readBriefFile: async () => PROSE,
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
            assessHeadAcceptance: async (_request) => {
              portCalls.push('acceptance');
              if (acceptanceAnswer === 'throw') {
                throw new Error('assessment unavailable');
              }
              return acceptanceAnswer;
            },
            assessHeadReceipts: async (_request) => {
              portCalls.push('receipts');
              if (receiptsAnswer === 'throw') {
                throw new Error('receipts assessment unavailable');
              }
              return receiptsAnswer;
            },
          },
        }),
    ...(options.wireGrant === false
      ? {}
      : {
          conductorForgeGrant: {
            issueConductorForgeGrant: async (request) => {
              grantRequests.push(request);
              portCalls.push('grant');
              if (grantAnswer === 'throw') {
                throw new Error('grant unavailable');
              }
              return grantAnswer;
            },
          },
        }),
    ...(options.wireForge === false
      ? {}
      : {
          executeForgeAction: {
            executeAuthorizedForgeAction: async (request) => {
              forgeRequests.push(request);
              portCalls.push('forge');
              if (forgeAnswer === 'throw') {
                throw new Error('forge unavailable');
              }
              return forgeAnswer;
            },
          },
        }),
    ...(options.wireWorkOrder === false
      ? {}
      : {
          workOrderRepo: {
            findWorkOrderById: async (workOrderId) => {
              portCalls.push('work-order');
              if (workOrderNull) {
                return null;
              }
              return makeWorkOrder({ ...workOrderExtra, id: workOrderId });
            },
          },
        }),
    ...(options.wireForgeRead === false
      ? {}
      : {
          forgeRead: {
            readPullRequest: async (_request) => {
              forgeReadRequests.push(_request);
              portCalls.push('forge-read');
              if (forgeReadAnswer === 'throw') {
                throw new Error('forge read unavailable');
              }
              return forgeReadAnswer;
            },
            isConfigured: () => true,
            listOpenPullRequestsByBase: async () => ({ outcome: "unavailable" as const, reason: "not-used" }),
          },
        }),
  };
  return {
    runRepo,
    runJournal,
    attemptRepo,
    grantRequests,
    forgeRequests,
    forgeReadRequests,
    portCalls,
    deps,
    setManifest: async (json) => {
      manifestJson = json;
      // SEC-5b: a re-frozen manifest re-freezes the stored attempts' digests
      // too, so every read of the served manifest verifies against it.
      if (json !== null) {
        const digest = simpleDeterministicHexDigest(PROSE + '\n' + json);
        for (const attempt of await attemptRepo.listAllAttempts()) {
          if (attempt.briefDigest !== digest) {
            await attemptRepo.saveAttempt({
              ...attempt,
              revision: (attempt.revision ?? 0) + 1,
              briefDigest: digest,
            });
          }
        }
      }
    },
    // The changed-on-disk path (SEC-5b): the served manifest changes without
    // any attempt digest being re-frozen — every digest read then mismatches.
    setChangedManifestOnDisk: (json) => {
      manifestJson = json;
    },
    setAcceptanceAnswer: (answer) => {
      acceptanceAnswer = answer;
    },
    setReceiptsAnswer: (answer) => {
      receiptsAnswer = answer;
    },
    setGrantAnswer: (answer) => {
      grantAnswer = answer;
    },
    setForgeAnswer: (answer) => {
      forgeAnswer = answer;
    },
    setForgeReadAnswer: (answer) => {
      forgeReadAnswer = answer;
    },
    setWorkOrderNull: (nullIt) => {
      workOrderNull = nullIt;
    },
    setWorkOrder: (extra) => {
      workOrderExtra = extra;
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

/** A collected attempt in `opening-pr`, accepted at the collected head. */
async function openingPrHarness(options: HarnessOptions = {}, record: LaneRunRecord = runRecord()): Promise<Harness> {
  const harness = await makeHarness(record, [collectedAttempt()], options);
  await conduct(harness, 'opening-pr', NOW);
  await appendIntent(harness, acceptKey(), null, NOW);
  await appendResult(harness, acceptKey(), 'completed', 'accepted', NOW);
  return harness;
}

/** A collected attempt in `pushing`, accepted at the collected head. */
async function pushingHarness(options: HarnessOptions = {}, record: LaneRunRecord = runRecord()): Promise<Harness> {
  const harness = await makeHarness(record, [collectedAttempt()], options);
  await conduct(harness, 'pushing', NOW);
  await appendIntent(harness, acceptKey(), null, NOW);
  await appendResult(harness, acceptKey(), 'completed', 'accepted', NOW);
  return harness;
}

describe('AdvanceLaneRunUseCase open-pr act (K6-6)', () => {
  it('test 1: a granted, executed open-pr journals pr-opened, saves the PR number and the next advance enters watching-ci', async () => {
    const harness = await openingPrHarness();
    const result = await advance(harness);
    expect(result).toEqual({
      outcome: 'acted',
      step: 'open-pr',
      key: openPrKey(),
      result: 'completed',
      reasonCode: 'pr-opened',
    });
    expect(harness.grantRequests).toEqual([
      {
        projectId: PROJECT_ID,
        workOrderId: WORK_ORDER_ID,
        attemptId: 'attempt-example-1',
        forgeKind: 'push-and-open-pr',
        expectedHeadSha: COMMIT,
        policyRevision: 'policy-example-1',
        acceptanceReceiptId: RECEIPT_ID,
      },
    ]);
    expect(harness.forgeRequests).toHaveLength(1);
    const forgeRequest = harness.forgeRequests[0]!;
    expect(forgeRequest).toMatchObject({
      attemptId: 'attempt-example-1',
      workOrderId: WORK_ORDER_ID,
      kind: 'push-and-open-pr',
      expectedHeadSha: COMMIT,
      authorizationGrantId: GRANT_ID,
      authorizedBy: DECISION_REVISION,
      title: 'Fleet work order wo-example-1',
    });
    // CB-D2: the run record has no baseBranch, so the PR base and the result
    // detail are `main`.
    expect(forgeRequest.baseBranch).toBe('main');
    expect(forgeRequest.body).toContain('## What');
    expect(forgeRequest.body).toContain('## Proof');
    expect(forgeRequest.body).toContain('## Hard to undo');
    expect(forgeRequest.body).toContain('## Assumptions');
    expect(forgeRequest.body).toContain('## Challenge this');
    expect(forgeRequest.body).toContain(HARD_TO_UNDO);
    expect(forgeRequest.body).toContain(ASSUMPTIONS);
    expect(forgeRequest.body).toContain(CHALLENGE_THIS);
    expect(forgeRequest.body).not.toContain('reviewer-example-1');
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.prNumber).toBe(7);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries.some((entry) => entry.kind === 'result' && entry.key === openPrKey() && entry.outcome === 'completed' && entry.reasonCode === 'pr-opened' && entry.detail === 'main')).toBe(true);
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'watching-ci' });
  });

  it('test 1b: an open-pr against a recorded chain base names it on the forge request and result detail', async () => {
    const harness = await openingPrHarness({}, runRecord({ baseBranch: 'chain/example' }));
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'open-pr',
      key: openPrKey(),
      result: 'completed',
      reasonCode: 'pr-opened',
    });
    expect(harness.forgeRequests).toHaveLength(1);
    expect(harness.forgeRequests[0]?.baseBranch).toBe('chain/example');
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries.some((entry) => entry.kind === 'result' && entry.key === openPrKey() && entry.outcome === 'completed' && entry.reasonCode === 'pr-opened' && entry.detail === 'chain/example')).toBe(true);
  });

  it('test 1c: the push grant carries the receipts-only rcp id and assessHeadAcceptance is never called (KF-22b)', async () => {
    const harness = await openingPrHarness();
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'open-pr',
      key: openPrKey(),
      result: 'completed',
      reasonCode: 'pr-opened',
    });
    expect(harness.grantRequests).toHaveLength(1);
    expect(harness.grantRequests[0]).toMatchObject({ acceptanceReceiptId: RECEIPT_ID });
    expect(RECEIPT_ID.startsWith('rcp-')).toBe(true);
    expect(harness.portCalls).toContain('receipts');
    expect(harness.portCalls).not.toContain('acceptance');
  });

  it('a head whose suites are owed to CI opens its pull request: the grant leaves those checks open and the body says so', async () => {
    const manifest = {
      ...DEFAULT_MANIFEST,
      acceptanceSpec: { commands: [{ argv: ['yarn', 'build'] }, { argv: ['yarn', 'test'] }] },
      acceptanceChecks: ['build', 'test'],
    };
    const raw = JSON.stringify(manifest);
    const harness = await makeHarness(runRecord(), [collectedAttempt({ briefDigest: simpleDeterministicHexDigest(PROSE + '\n' + raw) })]);
    const requests: unknown[] = [];
    const { acceptanceAssessment, artifactPort } = harness.deps;
    Object.assign(harness.deps, {
      artifactPort: { ...artifactPort, readBriefManifest: async () => raw },
      acceptanceAssessment: {
        ...acceptanceAssessment,
        assessHeadReceipts: async (request: unknown) => {
          requests.push(request);
          return { outcome: 'passed', receiptsId: RECEIPT_ID, assessedHeadSha: COMMIT };
        },
      },
    });
    await appendIntent(harness, acceptKey(), null, NOW);
    await appendResult(harness, acceptKey(), 'completed', 'acceptance-rejected', NOW, 'ci-owed');
    await conduct(harness, 'opening-pr', NOW);
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'open-pr', reasonCode: 'pr-opened' });
    expect(requests).toMatchObject([{ candidateHeadSha: COMMIT, deferredChecks: ['test'] }]);
    expect(JSON.stringify(harness.forgeRequests[0])).toContain('fast gate passed, test suites run in this');
  });

  it('test 2: missing frozen prNotes refuses forge-refused with no grant and no forge call, then the next advance parks step-refused open-pr', async () => {
    const harness = await openingPrHarness();
    await harness.setManifest(JSON.stringify({ stepLimit: 100, timeLimitSeconds: 2700, expectedArtifacts: [] }));
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'open-pr',
      key: openPrKey(),
      result: 'refused',
      reasonCode: 'forge-refused',
    });
    expect(harness.grantRequests).toEqual([]);
    expect(harness.forgeRequests).toEqual([]);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    const intents = entries.filter((entry) => entry.kind === 'intent' && entry.key === openPrKey());
    expect(intents).toHaveLength(1);
    expect(intents[0]!.mintedId).toBeNull();
    expect(await advance(harness)).toEqual({
      outcome: 'parked',
      reason: 'step-refused',
      qualifier: 'open-pr',
    });
  });

  it('test 2b (SEC-5b): a changed-on-disk frozen manifest refuses forge-refused with no intent, grant or forge call', async () => {
    const harness = await openingPrHarness();
    // A valid manifest whose bytes changed without any digest re-freeze: the
    // verified read fails closed before any intent, grant or forge call.
    harness.setChangedManifestOnDisk(JSON.stringify({ ...DEFAULT_MANIFEST, stepLimit: 101 }));
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'open-pr',
      key: openPrKey(),
      result: 'refused',
      reasonCode: 'forge-refused',
    });
    expect(harness.grantRequests).toEqual([]);
    expect(harness.forgeRequests).toEqual([]);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    const intents = entries.filter((entry) => entry.kind === 'intent' && entry.key === openPrKey());
    expect(intents).toHaveLength(1);
    expect(intents[0]!.mintedId).toBeNull();
  });

  it('test 3: a refused grant journals grant-refused with the keyed intent minted to the action id and no forge call', async () => {
    const harness = await openingPrHarness();
    harness.setGrantAnswer({ outcome: 'refused', reason: FORGE_REASON });
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'open-pr',
      key: openPrKey(),
      result: 'refused',
      reasonCode: 'grant-refused',
    });
    expect(harness.forgeRequests).toEqual([]);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    const intents = entries.filter((entry) => entry.kind === 'intent' && entry.key === openPrKey());
    expect(intents).toHaveLength(1);
    // The intent is minted to the action id before the grant, so it is never null.
    // The deterministic ulid minter consumed one id each for the conduct, the accept
    // intent and the accept result, so the action id is the minter's fourth value.
    expect(intents[0]!.mintedId).toBe('forge-01JB0000000000000000000003');
    const results = entries.filter((entry) => entry.kind === 'result' && entry.key === openPrKey());
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ outcome: 'refused', reasonCode: 'grant-refused' });
  });

  it('test 3b: a thrown grant journals exactly one refused/grant-refused result under the already-journalled intent and no forge call', async () => {
    const harness = await openingPrHarness();
    harness.setGrantAnswer('throw');
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'open-pr',
      key: openPrKey(),
      result: 'refused',
      reasonCode: 'grant-refused',
    });
    expect(harness.grantRequests).toHaveLength(1);
    expect(harness.forgeRequests).toEqual([]);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    const intents = entries.filter((entry) => entry.kind === 'intent' && entry.key === openPrKey());
    expect(intents).toHaveLength(1);
    expect(intents[0]!.mintedId).toBe('forge-01JB0000000000000000000003');
    const results = entries.filter((entry) => entry.kind === 'result' && entry.key === openPrKey());
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ outcome: 'refused', reasonCode: 'grant-refused' });
    // The spent one-way key parks on the next advance; no second grant is issued.
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'step-refused', qualifier: 'open-pr' });
    expect(harness.grantRequests).toHaveLength(1);
  });

  it('test 4: an ambiguous forge outcome leaves the intent pending; the reconcile that finds the PR at the head reconciles and fills the PR number, calling the forge action exactly once', async () => {
    const harness = await openingPrHarness();
    harness.setForgeAnswer({ outcome: 'refused', reason: FORGE_REASON, forgeAmbiguous: true });
    const first = await advance(harness);
    expect(first).toEqual({
      outcome: 'acted',
      step: 'open-pr',
      key: openPrKey(),
      result: 'ambiguous',
      reasonCode: 'forge-ambiguous',
    });
    expect(harness.forgeRequests).toHaveLength(1);
    const afterAct = await harness.runJournal.listForRun(RUN_ID);
    expect(afterAct.filter((entry) => entry.kind === 'result' && entry.key === openPrKey())).toEqual([]);
    harness.setForgeReadAnswer(openPullRequestAtHead(7));
    const reconciled = await advance(harness);
    expect(reconciled).toEqual({
      outcome: 'acted',
      step: 'open-pr',
      key: openPrKey(),
      result: 'reconciled',
      reasonCode: 'pr-opened',
    });
    expect(harness.forgeRequests).toHaveLength(1);
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.prNumber).toBe(7);
  });

  it('test 5: a reconcile that finds the PR at another head refuses; an unreadable read is ambiguous', async () => {
    const moved = await openingPrHarness();
    await appendIntent(moved, openPrKey(), null, NOW);
    moved.setForgeReadAnswer({
      outcome: 'found',
      pullRequest: {
        number: 7,
        state: 'open',
        mergeState: 'clean',
        headSha: MOVED_COMMIT,
        headRef: 'wt-example-1',
        isCrossRepository: false,
        headRepositoryOwner: 'example-owner',        baseRef: 'main',
        mergedAtIso: null,
        closedAtIso: null,
        mergeCommitSha: null,
      },
    });
    expect(await advance(moved)).toEqual({
      outcome: 'acted',
      step: 'open-pr',
      key: openPrKey(),
      result: 'refused',
      reasonCode: 'forge-refused',
    });
    const unreadable = await openingPrHarness();
    await appendIntent(unreadable, openPrKey(), null, NOW);
    unreadable.setForgeReadAnswer({ outcome: 'unavailable', reason: FORGE_REASON });
    expect(await advance(unreadable)).toEqual({
      outcome: 'acted',
      step: 'open-pr',
      key: openPrKey(),
      result: 'ambiguous',
      reasonCode: 'forge-ambiguous',
    });
  });

  it('reconciles a merged pull request at the head and the run then ends merged', async () => {
    const harness = await openingPrHarness();
    await appendIntent(harness, openPrKey(), 'forge-01JB00000000000000000000', NOW);
    harness.setForgeReadAnswer(pullRequestAtHead({
      state: 'merged',
      mergedAtIso: LATER,
      mergeCommitSha: 'd'.repeat(40),
    }));
    const reconciled = await advance(harness);
    expect(reconciled).toEqual({
      outcome: 'acted',
      step: 'open-pr',
      key: openPrKey(),
      result: 'reconciled',
      reasonCode: 'pr-opened',
    });
    // The reconcile only reads the forge: it reads the run's pull request and
    // never sends the action again.
    expect(harness.forgeReadRequests[harness.forgeReadRequests.length - 1]?.ref).toEqual({
      kind: 'branch',
      branchName: 'wt-example-1',
    });
    expect(harness.forgeRequests).toHaveLength(0);
    const results = (await harness.runJournal.listForRun(RUN_ID)).filter(
      (entry) => entry.kind === 'result' && entry.key === openPrKey(),
    );
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ outcome: 'reconciled', reasonCode: 'pr-opened' });
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.prNumber).toBe(7);
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'watching-ci' });
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'merged' });
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries.some((entry) => entry.kind === 'conduct' && entry.state === 'merged')).toBe(true);
  });

  it('refuses a reconcile against a pull request on another base', async () => {
    const cases = [
      { name: 'an open one', pullRequest: pullRequestAtHead({ baseRef: 'chain/other' }) },
      {
        name: 'a merged one',
        pullRequest: pullRequestAtHead({
          state: 'merged',
          baseRef: 'chain/other',
          mergedAtIso: LATER,
          mergeCommitSha: 'd'.repeat(40),
        }),
      },
    ];
    for (const { name, pullRequest } of cases) {
      const harness = await openingPrHarness();
      await appendIntent(harness, openPrKey(), null, NOW);
      harness.setForgeReadAnswer(pullRequest);
      expect(await advance(harness), name).toEqual({
        outcome: 'acted',
        step: 'open-pr',
        key: openPrKey(),
        result: 'refused',
        reasonCode: 'forge-refused',
      });
      const record = await harness.runRepo.get(RUN_ID);
      expect(record?.prNumber, name).toBeNull();
      expect(harness.forgeRequests, name).toHaveLength(0);
      const results = (await harness.runJournal.listForRun(RUN_ID)).filter(
        (entry) => entry.kind === 'result' && entry.key === openPrKey(),
      );
      expect(results, name).toHaveLength(1);
      expect(results[0], name).toMatchObject({ outcome: 'refused', reasonCode: 'forge-refused' });
    }
  });

  it('compares the base of the pull request with the base branch the run records', async () => {
    const chainRun = runRecord({ baseBranch: 'chain/example' });
    const own = await openingPrHarness({}, chainRun);
    await appendIntent(own, openPrKey(), null, NOW);
    own.setForgeReadAnswer(pullRequestAtHead({ baseRef: 'chain/example' }));
    expect(await advance(own)).toMatchObject({ result: 'reconciled', reasonCode: 'pr-opened' });
    expect((await own.runRepo.get(RUN_ID))?.prNumber).toBe(7);

    const other = await openingPrHarness({}, chainRun);
    await appendIntent(other, openPrKey(), null, NOW);
    other.setForgeReadAnswer(pullRequestAtHead({ baseRef: 'main' }));
    expect(await advance(other)).toMatchObject({ result: 'refused', reasonCode: 'forge-refused' });
    expect((await other.runRepo.get(RUN_ID))?.prNumber).toBeNull();
  });

  it('reads a stored run without a base branch as a run on main', async () => {
    expect(Object.hasOwn(runRecord(), 'baseBranch')).toBe(false);
    for (const [baseRef, result, prNumber] of [['main', 'reconciled', 7], ['chain/example', 'refused', null]] as const) {
      const harness = await openingPrHarness();
      await appendIntent(harness, openPrKey(), null, NOW);
      harness.setForgeReadAnswer(pullRequestAtHead({ baseRef }));
      expect(await advance(harness), baseRef).toMatchObject({ result });
      expect((await harness.runRepo.get(RUN_ID))?.prNumber, baseRef).toBe(prNumber);
    }
  });

  it.each([
    ['text that does not parse', '{"number":7,'],
    ['a null answer', 'null'],
    ['a missing base', pullRequestView({ baseRefName: undefined })],
    ['a null base', pullRequestView({ baseRefName: null })],
    ['an empty base', pullRequestView({ baseRefName: '' })],
    ['a base of a wrong type', pullRequestView({ baseRefName: 7 })],
    ['a missing head', pullRequestView({ headRefOid: undefined })],
    ['a null head', pullRequestView({ headRefOid: null })],
    ['a head of a wrong type', pullRequestView({ headRefOid: 7 })],
    ['a missing state', pullRequestView({ state: undefined })],
  ])('a forge answer with %s is unavailable and leaves the reconcile ambiguous', async (_name, stdout) => {
    // The same answer without the defect is adopted, so only the defect decides.
    expect(parsePullRequestView(pullRequestView(), BRANCH_REF)).toEqual(pullRequestAtHead());
    const read = parsePullRequestView(stdout, BRANCH_REF);
    expect(read.outcome).toBe('unavailable');
    const harness = await openingPrHarness();
    await appendIntent(harness, openPrKey(), null, NOW);
    harness.setForgeReadAnswer(read);
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'open-pr',
      key: openPrKey(),
      result: 'ambiguous',
      reasonCode: 'forge-ambiguous',
    });
    expect((await harness.runRepo.get(RUN_ID))?.prNumber).toBeNull();
    expect(harness.forgeRequests).toHaveLength(0);
  });

  it('refuses a merged pull request at another head and a closed one', async () => {
    const moved = await openingPrHarness();
    await appendIntent(moved, openPrKey(), null, NOW);
    moved.setForgeReadAnswer(pullRequestAtHead({
      state: 'merged',
      headSha: MOVED_COMMIT,
      mergedAtIso: LATER,
      mergeCommitSha: 'd'.repeat(40),
    }));
    expect(await advance(moved)).toEqual({
      outcome: 'acted',
      step: 'open-pr',
      key: openPrKey(),
      result: 'refused',
      reasonCode: 'forge-refused',
    });
    expect((await moved.runRepo.get(RUN_ID))?.prNumber).toBeNull();
    const closed = await openingPrHarness();
    await appendIntent(closed, openPrKey(), null, NOW);
    closed.setForgeReadAnswer(pullRequestAtHead({ state: 'closed', closedAtIso: LATER }));
    expect(await advance(closed)).toEqual({
      outcome: 'acted',
      step: 'open-pr',
      key: openPrKey(),
      result: 'refused',
      reasonCode: 'forge-refused',
    });
    expect((await closed.runRepo.get(RUN_ID))?.prNumber).toBeNull();
    expect(closed.forgeRequests).toHaveLength(0);
  });

  it('test 6: a forge refusal with no ambiguity journals forge-refused', async () => {
    const harness = await openingPrHarness();
    harness.setForgeAnswer({ outcome: 'refused', reason: 'head moved' });
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'open-pr',
      key: openPrKey(),
      result: 'refused',
      reasonCode: 'forge-refused',
    });
    expect(harness.forgeRequests).toHaveLength(1);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries.some((entry) => entry.kind === 'result' && entry.key === openPrKey() && entry.outcome === 'refused' && entry.reasonCode === 'forge-refused')).toBe(true);
  });

  it('test 7: after a crash the one-way key is never re-sent: the reconcile settles the intent and the forge action is never called', async () => {
    const harness = await openingPrHarness();
    await appendIntent(harness, openPrKey(), 'forge-01JB00000000000000000000', NOW);
    harness.setForgeReadAnswer(openPullRequestAtHead(7));
    const result = await advance(harness);
    expect(result).toEqual({
      outcome: 'acted',
      step: 'open-pr',
      key: openPrKey(),
      result: 'reconciled',
      reasonCode: 'pr-opened',
    });
    expect(harness.forgeRequests).toHaveLength(0);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries.filter((entry) => entry.kind === 'intent' && entry.key === openPrKey())).toHaveLength(1);
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.prNumber).toBe(7);
  });

  it('test 8: a null work order waits facts-inconsistent and a missing grant wiring is not-wired', async () => {
    const nullWorkOrder = await openingPrHarness();
    nullWorkOrder.setWorkOrderNull(true);
    expect(await advance(nullWorkOrder)).toEqual({ outcome: 'waiting', reason: 'facts-inconsistent' });
    const unwired = await openingPrHarness({ wireGrant: false });
    expect(await advance(unwired)).toEqual({ outcome: 'not-wired', step: 'open-pr' });
  });

  it('uses the registered pullRequestTitle as the forge request title and inside the What section', async () => {
    const harness = await openingPrHarness();
    harness.setWorkOrder({ pullRequestTitle: 'Open the gate' });
    await advance(harness);
    expect(harness.forgeRequests[0]!.title).toBe('Open the gate');
    expect(harness.forgeRequests[0]!.body).toContain('Open the gate');
    expect(harness.forgeRequests[0]!.body).toContain('Work order: wo-example-1');
    expect(harness.forgeRequests[0]!.title).not.toBe('Fleet work order wo-example-1');
  });

  it('refuses a leading-space pullRequestTitle with forge-refused before any grant or forge call and parks on the next advance', async () => {
    const harness = await openingPrHarness();
    harness.setWorkOrder({ pullRequestTitle: ' Open the gate' });
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'open-pr',
      key: openPrKey(),
      result: 'refused',
      reasonCode: 'forge-refused',
    });
    expect(harness.grantRequests).toEqual([]);
    expect(harness.forgeRequests).toEqual([]);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    const intents = entries.filter((entry) => entry.kind === 'intent' && entry.key === openPrKey());
    expect(intents).toHaveLength(1);
    expect(intents[0]!.mintedId).toBeNull();
    expect(await advance(harness)).toEqual({
      outcome: 'parked',
      reason: 'step-refused',
      qualifier: 'open-pr',
    });
  });
});

describe('AdvanceLaneRunUseCase push act (K6-6)', () => {
  it('test 9: a granted, executed push journals pushed with no title, body or prNumber write', async () => {
    const harness = await pushingHarness();
    harness.setForgeReadAnswer({
      outcome: 'found',
      pullRequest: {
        number: 7,
        state: 'open',
        mergeState: 'clean',
        headSha: MOVED_COMMIT,
        headRef: 'wt-example-1',
        isCrossRepository: false,
        headRepositoryOwner: 'example-owner',        baseRef: 'main',
        mergedAtIso: null,
        closedAtIso: null,
        mergeCommitSha: null,
      },
    });
    const result = await advance(harness);
    expect(result).toEqual({
      outcome: 'acted',
      step: 'push',
      key: pushKey(),
      result: 'completed',
      reasonCode: 'pushed',
    });
    expect(harness.grantRequests).toEqual([
      {
        projectId: PROJECT_ID,
        workOrderId: WORK_ORDER_ID,
        attemptId: 'attempt-example-1',
        forgeKind: 'push-to-pr',
        expectedHeadSha: COMMIT,
        policyRevision: 'policy-example-1',
        acceptanceReceiptId: RECEIPT_ID,
      },
    ]);
    expect(harness.forgeRequests).toHaveLength(1);
    expect(harness.forgeRequests[0]).toMatchObject({
      attemptId: 'attempt-example-1',
      workOrderId: WORK_ORDER_ID,
      kind: 'push-to-pr',
      expectedHeadSha: COMMIT,
      authorizationGrantId: GRANT_ID,
      authorizedBy: DECISION_REVISION,
    });
    expect(harness.forgeRequests[0]!.title).toBeUndefined();
    expect(harness.forgeRequests[0]!.body).toBeUndefined();
    // The push names the base its pull request must be on (`main` for a record without one); its result detail stays null.
    expect(harness.forgeRequests[0]!.baseBranch).toBe('main');
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.prNumber).toBeNull();
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries.some((entry) => entry.kind === 'result' && entry.key === pushKey() && entry.outcome === 'completed' && entry.reasonCode === 'pushed' && entry.detail === null)).toBe(true);
  });

  it('a push of a run on a chain branch names that branch on the forge request', async () => {
    const harness = await pushingHarness({}, runRecord({ baseBranch: 'chain/example' }));
    harness.setForgeReadAnswer(pullRequestAtHead({ headSha: MOVED_COMMIT, baseRef: 'chain/example' }));
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'push', result: 'completed' });
    expect(harness.forgeRequests).toMatchObject([{ kind: 'push-to-pr', baseBranch: 'chain/example' }]);
  });

  it('test 10: an ambiguous push outcome leaves the intent pending and a reconcile at the head pushes once', async () => {
    const harness = await pushingHarness();
    harness.setForgeReadAnswer({
      outcome: 'found',
      pullRequest: {
        number: 7,
        state: 'open',
        mergeState: 'clean',
        headSha: MOVED_COMMIT,
        headRef: 'wt-example-1',
        isCrossRepository: false,
        headRepositoryOwner: 'example-owner',        baseRef: 'main',
        mergedAtIso: null,
        closedAtIso: null,
        mergeCommitSha: null,
      },
    });
    harness.setForgeAnswer({ outcome: 'refused', reason: FORGE_REASON, forgeAmbiguous: true });
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'push',
      key: pushKey(),
      result: 'ambiguous',
      reasonCode: 'forge-ambiguous',
    });
    expect(harness.forgeRequests).toHaveLength(1);
    harness.setForgeReadAnswer(openPullRequestAtHead(7));
    // UN2: the push reconcile observes the forge instead of re-pushing; a PR
    // found at the exact head proves the push landed, so the reason code is
    // the typed `observed-done`, and the forge action port is never called
    // again (one request from the act, none from the reconcile).
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'push',
      key: pushKey(),
      result: 'reconciled',
      reasonCode: 'observed-done',
    });
    expect(harness.forgeRequests).toHaveLength(1);
  });

  it('a push that landed before its pull request changed base is recorded as neither refused nor missing, and parks', async () => {
    const harness = await pushingHarness();
    harness.setForgeReadAnswer(pullRequestAtHead({ headSha: MOVED_COMMIT }));
    harness.setForgeAnswer({ outcome: 'refused', reason: FORGE_REASON, forgeAmbiguous: true });
    expect(await advance(harness)).toMatchObject({ step: 'push', result: 'ambiguous' });
    harness.setForgeReadAnswer(pullRequestAtHead({ baseRef: 'chain/example' }));
    expect(await advance(harness)).toMatchObject({ step: 'push', result: 'uncertain', reasonCode: 'unobservable' });
    expect(await advance(harness)).toMatchObject({ outcome: 'parked', reason: 'ambiguous', qualifier: 'push' });
    const results = (await harness.runJournal.listForRun(RUN_ID)).filter((entry) => entry.kind === 'result' && entry.key === pushKey());
    expect(results.map((entry) => entry.outcome)).toEqual(['uncertain']);
    expect(harness.forgeRequests).toHaveLength(1);
  });

  it('test 11: a push whose head moved since the grant is refused by the forge and journals forge-refused, then parks step-refused push', async () => {
    const harness = await pushingHarness();
    harness.setForgeReadAnswer({
      outcome: 'found',
      pullRequest: {
        number: 7,
        state: 'open',
        mergeState: 'clean',
        headSha: MOVED_COMMIT,
        headRef: 'wt-example-1',
        isCrossRepository: false,
        headRepositoryOwner: 'example-owner',        baseRef: 'main',
        mergedAtIso: null,
        closedAtIso: null,
        mergeCommitSha: null,
      },
    });
    // The forge re-checks the expected head at push time (ForgeActionAdapter): a moved head is a plain refusal.
    harness.setForgeAnswer({ outcome: 'refused', reason: 'expected head moved' });
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'push',
      key: pushKey(),
      result: 'refused',
      reasonCode: 'forge-refused',
    });
    expect(harness.forgeRequests).toHaveLength(1);
    expect(harness.forgeRequests[0]).toMatchObject({ kind: 'push-to-pr', expectedHeadSha: COMMIT });
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries.some((entry) => entry.kind === 'result' && entry.key === pushKey() && entry.outcome === 'refused' && entry.reasonCode === 'forge-refused')).toBe(true);
    expect(JSON.stringify(entries)).not.toContain('expected head moved');
    // The one-way key is spent: the next advance parks for the owner instead of pushing again.
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'step-refused', qualifier: 'push' });
    expect(harness.forgeRequests).toHaveLength(1);
  });

  it('test 12: a spent open-pr key parks step-refused open-pr without a new intent or grant/forge calls', async () => {
    const harness = await openingPrHarness();
    await appendIntent(harness, openPrKey(), null, NOW);
    await appendResult(harness, openPrKey(), 'completed', 'pr-opened', NOW);
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'step-refused', qualifier: 'open-pr' });
    expect(harness.grantRequests).toEqual([]);
    expect(harness.forgeRequests).toEqual([]);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries.filter((entry) => entry.kind === 'intent' && entry.key === openPrKey())).toHaveLength(1);
  });

  it('test 13: a spent push key parks step-refused push without a new intent or grant/forge calls', async () => {
    const harness = await pushingHarness();
    harness.setForgeReadAnswer({
      outcome: 'found',
      pullRequest: {
        number: 7,
        state: 'open',
        mergeState: 'clean',
        headSha: MOVED_COMMIT,
        headRef: 'wt-example-1',
        isCrossRepository: false,
        headRepositoryOwner: 'example-owner',        baseRef: 'main',
        mergedAtIso: null,
        closedAtIso: null,
        mergeCommitSha: null,
      },
    });
    await appendIntent(harness, pushKey(), null, NOW);
    await appendResult(harness, pushKey(), 'completed', 'pushed', NOW);
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'step-refused', qualifier: 'push' });
    expect(harness.grantRequests).toEqual([]);
    expect(harness.forgeRequests).toEqual([]);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries.filter((entry) => entry.kind === 'intent' && entry.key === pushKey())).toHaveLength(1);
  });

  it('test 13b: a push key whose latest result is uncertain parks ambiguous with no new intent, grant or forge call', async () => {
    const harness = await pushingHarness();
    await appendIntent(harness, pushKey(), null, NOW);
    await appendResult(harness, pushKey(), 'uncertain', 'unobservable', NOW);
    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'ambiguous', qualifier: 'push' });
    expect(harness.grantRequests).toEqual([]);
    expect(harness.forgeRequests).toEqual([]);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries.filter((entry) => entry.kind === 'intent' && entry.key === pushKey())).toHaveLength(1);
    expect(entries.filter((entry) => entry.kind === 'result' && entry.key === pushKey())).toHaveLength(1);
  });

  it('test 14: a crash between the intent and the grant reconciles by the forge read, never a second grant', async () => {
    const harness = await openingPrHarness();
    await appendIntent(harness, openPrKey(), 'forge-01JB00000000000000000000', NOW);
    harness.setForgeReadAnswer(openPullRequestAtHead(7));
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'open-pr',
      key: openPrKey(),
      result: 'reconciled',
      reasonCode: 'pr-opened',
    });
    expect(harness.grantRequests).toEqual([]);
    expect(harness.forgeRequests).toEqual([]);
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.prNumber).toBe(7);
  });
});

describe('AdvanceLaneRunUseCase recorded branch (KF-5b)', () => {
  const BRANCH = 'fleet/' + RUN_ID;

  it("the open-pr forge request carries the run's recorded branch", async () => {
    const harness = await openingPrHarness({}, runRecord({ branchName: BRANCH }));
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'open-pr',
      key: openPrKey(),
      result: 'completed',
      reasonCode: 'pr-opened',
    });
    expect(harness.forgeRequests).toHaveLength(1);
    expect(harness.forgeRequests[0]).toMatchObject({ kind: 'push-and-open-pr', branchName: BRANCH });
  });

  it("the open-pr reconcile reads the PR by the recorded branch", async () => {
    const harness = await openingPrHarness({}, runRecord({ branchName: BRANCH }));
    harness.setForgeAnswer({ outcome: 'refused', reason: FORGE_REASON, forgeAmbiguous: true });
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'open-pr',
      key: openPrKey(),
      result: 'ambiguous',
      reasonCode: 'forge-ambiguous',
    });
    harness.setForgeReadAnswer(openPullRequestAtHead(7));
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'open-pr',
      key: openPrKey(),
      result: 'reconciled',
      reasonCode: 'pr-opened',
    });
    // The facts read (gc) and the reconcile read all name the recorded branch.
    expect(harness.forgeReadRequests).toHaveLength(3);
    expect(
      harness.forgeReadRequests.every(
        (request) => request.ref.kind === 'branch' && request.ref.branchName === BRANCH,
      ),
    ).toBe(true);
  });

  it("the push forge request carries the run's recorded branch", async () => {
    const harness = await pushingHarness({}, runRecord({ branchName: BRANCH }));
    harness.setForgeReadAnswer({
      outcome: 'found',
      pullRequest: {
        number: 7,
        state: 'open',
        mergeState: 'clean',
        headSha: MOVED_COMMIT,
        headRef: 'wt-example-1',
        isCrossRepository: false,
        headRepositoryOwner: 'example-owner',        baseRef: 'main',
        mergedAtIso: null,
        closedAtIso: null,
        mergeCommitSha: null,
      },
    });
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'push',
      key: pushKey(),
      result: 'completed',
      reasonCode: 'pushed',
    });
    expect(harness.forgeRequests).toHaveLength(1);
    expect(harness.forgeRequests[0]).toMatchObject({ kind: 'push-to-pr', branchName: BRANCH });
  });

  it('old records without the field keep the worktree-path fallback and forward no branchName', async () => {
    const harness = await openingPrHarness();
    harness.setForgeAnswer({ outcome: 'refused', reason: FORGE_REASON, forgeAmbiguous: true });
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'open-pr',
      key: openPrKey(),
      result: 'ambiguous',
      reasonCode: 'forge-ambiguous',
    });
    expect(harness.forgeRequests[0]).not.toHaveProperty('branchName');
    harness.setForgeReadAnswer(openPullRequestAtHead(7));
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'open-pr',
      key: openPrKey(),
      result: 'reconciled',
      reasonCode: 'pr-opened',
    });
    // The facts read (twice) and the reconcile read all fall back to the
    // worktree path's last segment for old records.
    expect(harness.forgeReadRequests).toHaveLength(3);
    expect(
      harness.forgeReadRequests.every(
        (request) => request.ref.kind === 'branch' && request.ref.branchName === 'wt-example-1',
      ),
    ).toBe(true);
  });
});

describe('AdvanceLaneRunUseCase merge train suffix', () => {
  const SELF = { branchName: `fleet/${RUN_ID}` };
  const PLAIN = 'Fleet work order wo-example-1';
  const OTHER_RUN = 'run-01JB0000000000000000000001';
  const QUEUED = `12 ${MOVED_COMMIT} main`;

  interface Partner {
    readonly record?: Record<string, unknown>;
    readonly state?: Parameters<typeof laneRunConductEntry>[2];
    readonly repository?: string;
  }

  async function openedTitle(input: {
    readonly self?: Record<string, unknown>;
    readonly partner?: Partner;
    readonly queue?: () => Promise<readonly string[]>;
    readonly wired?: boolean;
    readonly listRuns?: () => Promise<readonly LaneRunRecord[]>;
    readonly suitesInCi?: boolean;
  }): Promise<string | undefined> {
    const harness = await openingPrHarness({}, runRecord({ ...SELF, ...input.self }));
    if (input.suitesInCi !== undefined) {
      const gate = stepKey({ round: 0, step: 'gate' as never, seatIndex: 0, attemptOrdinal: null, head12: HEAD12 });
      await appendIntent(harness, gate, input.suitesInCi ? 'suites-in-ci' : null, NOW);
      await appendResult(harness, gate, 'completed', 'gate-passed', NOW);
    }
    if (input.partner !== undefined) {
      const { record, state } = input.partner;
      const created = await harness.runRepo.create(runRecord({ runId: OTHER_RUN, workOrderId: 'wo-example-2', ...record }));
      expect(created.outcome).toBe('saved');
      if (state !== undefined) {
        const appended = await harness.runJournal.append(laneRunConductEntry(harness.deps.newUlid(), OTHER_RUN, state, NOW));
        expect(appended.outcome).toBe('appended');
      }
    }
    const findWorkOrderById = harness.deps.workOrderRepo!.findWorkOrderById;
    const deps: AdvanceLaneRunDependencies = {
      ...harness.deps,
      workOrderRepo: {
        findWorkOrderById: async (id) => {
          const order = await findWorkOrderById(id);
          return order !== null && id === 'wo-example-2' ? { ...order, repository: input.partner?.repository ?? order.repository } : order;
        },
      },
      ...(input.listRuns === undefined
        ? {}
        : { runRepo: new Proxy(harness.runRepo, { get: (target, key) => (key === 'list' ? input.listRuns : bound(target, key)) }) }),
      ...(input.wired === false ? {} : { mergeTrainPartner: { readQueueLines: input.queue ?? (async () => []), timeoutMs: 50 } }),
    };
    await advance({ ...harness, deps });
    expect(harness.forgeRequests).toHaveLength(1);
    expect(harness.forgeRequests[0]!.body).not.toContain('[train]');
    return harness.forgeRequests[0]!.title;
  }

  function bound(target: object, key: string | symbol): unknown {
    const value: unknown = Reflect.get(target, key, target);
    return typeof value === 'function' ? value.bind(target) : value;
  }

  it.each(['accepting', 'awaiting-premerge', 'opening-pr', 'pushing', 'watching-ci', 'merging'] as const)(
    'adds the exact suffix when another run is %s',
    async (state) => {
      expect(await openedTitle({ partner: { state } })).toBe(`${PLAIN} [train]`);
    },
  );

  it.each(['ready', 'running', 'gating', 'code-review', 'fixing', 'merged', 'stopped'] as const)(
    'adds nothing when the only other run is %s',
    async (state) => {
      expect(await openedTitle({ partner: { state } })).toBe(PLAIN);
    },
  );

  it('counts a run parked for the merge, and no other park', async () => {
    const parked = (reason: string) => ({ reason, qualifier: null, parkedFrom: 'merging', questionId: null });
    expect(await openedTitle({ partner: { state: 'parked', record: { parked: parked('owner-merge'), parkCount: 1 } } })).toBe(`${PLAIN} [train]`);
    expect(await openedTitle({ partner: { state: 'parked', record: { parked: parked('one-way-door'), parkCount: 1 } } })).toBe(PLAIN);
  });

  it('counts a pull request for main in the train queue, and no other line', async () => {
    expect(await openedTitle({ queue: async () => [QUEUED] })).toBe(`${PLAIN} [train]`);
    expect(await openedTitle({ queue: async () => [`12 ${MOVED_COMMIT} chain/x`, 'garbage', ''] })).toBe(PLAIN);
  });

  it('adds nothing alone, unwired, for another repository or for another base', async () => {
    expect(await openedTitle({})).toBe(PLAIN);
    expect(await openedTitle({ wired: false, partner: { state: 'merging' } })).toBe(PLAIN);
    expect(await openedTitle({ partner: { state: 'merging', repository: 'other-repo' } })).toBe(PLAIN);
    expect(await openedTitle({ partner: { state: 'merging', record: { baseBranch: 'chain/x' } } })).toBe(PLAIN);
    expect(await openedTitle({ self: { baseBranch: 'chain/x' }, queue: async () => [QUEUED] })).toBe(PLAIN);
    expect(await openedTitle({ self: { branchName: 'feat/x' }, queue: async () => [QUEUED] })).toBe(PLAIN);
  });

  it('adds nothing to a run that takes its test suites from its own pull request', async () => {
    expect(await openedTitle({ suitesInCi: true, queue: async () => [QUEUED] })).toBe(PLAIN);
    expect(await openedTitle({ suitesInCi: false, queue: async () => [QUEUED] })).toBe(`${PLAIN} [train]`);
  });

  it('adds nothing when the check fails or is slow, and still opens the pull request', async () => {
    const never = () => new Promise<never>(() => undefined);
    expect(await openedTitle({ partner: { state: 'merging' }, listRuns: async () => Promise.reject(new Error('unreadable')) })).toBe(PLAIN);
    expect(await openedTitle({ partner: { state: 'merging' }, listRuns: never })).toBe(PLAIN);
    expect(await openedTitle({ partner: { state: 'merging' }, queue: never })).toBe(PLAIN);
  });

  it('an unreadable queue still lets the runs answer', async () => {
    expect(await openedTitle({ partner: { state: 'merging' }, queue: async () => Promise.reject(new Error('x')) })).toBe(`${PLAIN} [train]`);
  });

  it('never doubles the suffix and never exceeds the forge title limit', () => {
    expect(withMergeTrainCode('A title [train]')).toBe('A title [train]');
    expect(withMergeTrainCode('x'.repeat(248))).toBe(`${'x'.repeat(248)} [train]`);
    expect(withMergeTrainCode('x'.repeat(249))).toBe('x'.repeat(249));
  });
});

describe('AdvanceLaneRunUseCase conducted-open tier label (CP1B)', () => {
  it('open-pr for a tier 2 run sets tierLabel to tier:2', async () => {
    const harness = await openingPrHarness();
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'open-pr',
      key: openPrKey(),
      result: 'completed',
      reasonCode: 'pr-opened',
    });
    expect(harness.forgeRequests).toHaveLength(1);
    expect(harness.forgeRequests[0]!.tierLabel).toBe('tier:2');
  });

  it('open-pr for a tier 1 run sets tierLabel to tier:1', async () => {
    const harness = await openingPrHarness({}, runRecord({ tier: 1 }));
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'open-pr',
      key: openPrKey(),
      result: 'completed',
      reasonCode: 'pr-opened',
    });
    expect(harness.forgeRequests).toHaveLength(1);
    expect(harness.forgeRequests[0]!.tierLabel).toBe('tier:1');
  });

  it('a push to an existing pull request does not carry a tier label', async () => {
    const harness = await pushingHarness();
    harness.setForgeReadAnswer({
      outcome: 'found',
      pullRequest: {
        number: 7,
        state: 'open',
        mergeState: 'clean',
        headSha: MOVED_COMMIT,
        headRef: 'wt-example-1',
        isCrossRepository: false,
        headRepositoryOwner: 'example-owner',
        baseRef: 'main',
        mergedAtIso: null,
        closedAtIso: null,
        mergeCommitSha: null,
      },
    });
    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'push',
      key: pushKey(),
      result: 'completed',
      reasonCode: 'pushed',
    });
    expect(harness.forgeRequests).toHaveLength(1);
    expect(harness.forgeRequests[0]!.tierLabel).toBeUndefined();
  });
});

describe('R4a: the parked open-pr recovery', () => {
  const RESUME_CLI_KEY = `${RUN_ID}/park/1/resume@cli`;
  const RESUME_ENTRY = '01JB0000000000000000000099';

  function parkedOpenPrRecord(overrides: Record<string, unknown> = {}): LaneRunRecord {
    return runRecord({
      parked: { reason: 'ambiguous', qualifier: 'open-pr', parkedFrom: 'opening-pr', questionId: null },
      parkCount: 1,
      branchName: `fleet/${RUN_ID}`,
      ...overrides,
    });
  }

  function parkedBranchBehindRecord(): LaneRunRecord {
    return runRecord({
      parked: { reason: 'branch-behind', qualifier: null, parkedFrom: 'merging', questionId: null },
      parkCount: 1,
      prNumber: 7,
      branchName: `fleet/${RUN_ID}`,
    });
  }

  function openPrBranchRef(): { kind: 'branch'; branchName: string } {
    return { kind: 'branch', branchName: `fleet/${RUN_ID}` };
  }

  /** Whether a journal key is an open-pr step intent (R4a). */
  function isOpenPrIntentKey(key: string | null): boolean {
    if (key === null) {
      return false;
    }
    const parsed = parseLaneRunKey(key);
    return parsed !== null && parsed.kind === 'step' && parsed.step === 'open-pr';
  }

  /** The spent open-pr intent with its ambiguous forge result, optionally settled. */
  async function seedSpentOpenPrKey(harness: Harness, settled: boolean): Promise<void> {
    await appendIntent(harness, openPrKey(), null, NOW);
    await appendResult(harness, openPrKey(), 'ambiguous', 'forge-ambiguous', NOW);
    if (settled) {
      await appendResult(harness, openPrKey(), 'reconciled', 'pr-opened', NOW);
    }
  }

  function resumeOf(
    harness: Harness,
    wire: { forgeRead?: boolean; attemptRepo?: boolean; attemptRepoOverride?: Pick<AttemptRepositoryPort, 'findAttemptById'> } = {},
  ): ResumeLaneRunUseCase {
    let attemptRepo: Pick<AttemptRepositoryPort, 'findAttemptById'> | undefined = harness.attemptRepo;
    if (wire.attemptRepoOverride !== undefined) {
      attemptRepo = wire.attemptRepoOverride;
    }
    if (wire.attemptRepo === false) {
      attemptRepo = undefined;
    }
    return new ResumeLaneRunUseCase({
      runRepo: harness.runRepo,
      runJournal: harness.runJournal,
      newUlid: harness.deps.newUlid,
      ...(wire.forgeRead === false ? {} : { forgeRead: harness.deps.forgeRead }),
      ...(attemptRepo === undefined ? {} : { attemptRepo }),
    });
  }

  it('a run parked ambiguous open-pr reads its PR by branch while parked and stays parked', async () => {
    const harness = await makeHarness(parkedOpenPrRecord(), [collectedAttempt()], { wireForgeRead: true });
    await conduct(harness, 'parked', NOW);
    await seedSpentOpenPrKey(harness, false);
    harness.setForgeReadAnswer(openPullRequestAtHead(7));
    expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'parked' });
    expect(harness.forgeReadRequests[0]?.ref).toEqual(openPrBranchRef());
  });

  it('a branch-behind park reads its PR by branch while parked and stays parked', async () => {
    const harness = await makeHarness(parkedBranchBehindRecord(), [collectedAttempt()], { wireForgeRead: true });
    await conduct(harness, 'parked', NOW);
    harness.setForgeReadAnswer(openPullRequestAtHead(7));
    expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'parked' });
    expect(harness.forgeReadRequests[0]?.ref).toEqual(openPrBranchRef());
  });

  it('the settled open-pr park leaves to watching-ci with no second open-pr intent', async () => {
    const harness = await makeHarness(parkedOpenPrRecord({ prNumber: 7 }), [collectedAttempt()], { wireForgeRead: true });
    await conduct(harness, 'parked', NOW);
    await seedSpentOpenPrKey(harness, true);
    harness.setForgeReadAnswer(openPullRequestAtHead(7));
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'watching-ci' });
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.parked).toBeNull();
    expect(record?.prNumber).toBe(7);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    const openPrIntents = entries.filter(
      (entry) => entry.kind === 'intent' && isOpenPrIntentKey(entry.key),
    );
    expect(openPrIntents).toHaveLength(1);
    expect(entries.some((entry) => entry.kind === 'conduct' && entry.state === 'watching-ci')).toBe(true);
  });

  it('the settled park stays parked while the spent key is unsettled', async () => {
    const harness = await makeHarness(parkedOpenPrRecord({ prNumber: 7 }), [collectedAttempt()], { wireForgeRead: true });
    await conduct(harness, 'parked', NOW);
    await seedSpentOpenPrKey(harness, false);
    harness.setForgeReadAnswer(openPullRequestAtHead(7));
    expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'parked' });
    expect((await harness.runRepo.get(RUN_ID))?.parked).not.toBeNull();
  });

  it('a resume of the open case adopts exactly one matching PR and journals reconciled and prNumber together', async () => {
    const harness = await makeHarness(parkedOpenPrRecord(), [collectedAttempt()], { wireForgeRead: true });
    await conduct(harness, 'parked', NOW);
    await seedSpentOpenPrKey(harness, false);
    const resume = resumeOf(harness);
    expect(await resume.requestResume({ runId: RUN_ID, via: 'cli', entryId: RESUME_ENTRY, nowIso: NOW })).toEqual({
      outcome: 'resume-recorded',
      runId: RUN_ID,
      to: 'opening-pr',
      key: RESUME_CLI_KEY,
    });
    harness.setForgeReadAnswer(openPullRequestAtHead(7));
    expect(
      await resume.applyPendingResume({ runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, nowIso: NOW }),
    ).toEqual({ outcome: 'resumed', to: 'watching-ci', key: RESUME_CLI_KEY });
    expect(harness.forgeReadRequests[harness.forgeReadRequests.length - 1]?.ref).toEqual(openPrBranchRef());
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.prNumber).toBe(7);
    expect(record?.parked).toEqual({ reason: 'ambiguous', qualifier: 'open-pr', parkedFrom: 'opening-pr', questionId: null });
    expect(record?.revision).toBe(2);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(
      entries.some(
        (entry) => entry.kind === 'result' && entry.key === openPrKey() && entry.outcome === 'reconciled' && entry.reasonCode === 'pr-opened',
      ),
    ).toBe(true);
    expect(
      entries.some(
        (entry) => entry.kind === 'result' && entry.key === RESUME_CLI_KEY && entry.outcome === 'reconciled' && entry.reasonCode === 'resumed',
      ),
    ).toBe(true);
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'watching-ci' });
    const after = await harness.runJournal.listForRun(RUN_ID);
    expect(after.filter((entry) => entry.kind === 'intent' && isOpenPrIntentKey(entry.key))).toHaveLength(1);
  });

  it('a resume whose read shows another base, not-found, unreadable or a throw writes nothing and stays parked', async () => {
    const movedBase = {
      outcome: 'found' as const,
      pullRequest: {
        number: 7,
        state: 'open' as const,
        mergeState: 'clean' as const,
        headSha: COMMIT,
        headRef: `fleet/${RUN_ID}`,
        isCrossRepository: false,
        headRepositoryOwner: 'example-owner',        baseRef: 'chain/other',
        mergedAtIso: null,
        closedAtIso: null,
        mergeCommitSha: null,
      },
    };
    const cases: Array<{ answer: ReadPullRequestResult | 'throw' }> = [
      { answer: movedBase },
      { answer: { outcome: 'not-found' } },
      { answer: { outcome: 'unavailable', reason: 'gh pr view failed (exit 1)' } },
      { answer: 'throw' },
    ];
    for (const { answer } of cases) {
      const harness = await makeHarness(parkedOpenPrRecord(), [collectedAttempt()], { wireForgeRead: true });
      await conduct(harness, 'parked', NOW);
      await seedSpentOpenPrKey(harness, false);
      const resume = resumeOf(harness);
      await resume.requestResume({ runId: RUN_ID, via: 'cli', entryId: RESUME_ENTRY, nowIso: NOW });
      harness.setForgeReadAnswer(answer);
      expect(
        await resume.applyPendingResume({ runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, nowIso: NOW }),
      ).toEqual({ outcome: 'refused', key: RESUME_CLI_KEY, reason: 'forge-ambiguous' });
      const record = await harness.runRepo.get(RUN_ID);
      expect(record?.prNumber).toBeNull();
      expect(record?.parked).not.toBeNull();
      const resumeResults = (await harness.runJournal.listForRun(RUN_ID)).filter(
        (entry) => entry.kind === 'result' && entry.key === RESUME_CLI_KEY,
      );
      expect(resumeResults).toHaveLength(1);
      expect(resumeResults[0]).toMatchObject({ outcome: 'ambiguous', reasonCode: 'forge-ambiguous' });
    }
  });

  it('a head changed between the facts read and the resume write stays parked with prNumber null', async () => {
    const harness = await makeHarness(parkedOpenPrRecord(), [collectedAttempt()], { wireForgeRead: true });
    await conduct(harness, 'parked', NOW);
    await seedSpentOpenPrKey(harness, false);
    harness.setForgeReadAnswer(openPullRequestAtHead(7));
    expect(await advance(harness)).toEqual({ outcome: 'waiting', reason: 'parked' });
    const resume = resumeOf(harness);
    await resume.requestResume({ runId: RUN_ID, via: 'cli', entryId: RESUME_ENTRY, nowIso: NOW });
    harness.setForgeReadAnswer({
      outcome: 'found',
      pullRequest: {
        number: 7,
        state: 'open',
        mergeState: 'clean',
        headSha: MOVED_COMMIT,
        headRef: `fleet/${RUN_ID}`,
        isCrossRepository: false,
        headRepositoryOwner: 'example-owner',        baseRef: 'main',
        mergedAtIso: null,
        closedAtIso: null,
        mergeCommitSha: null,
      },
    });
    expect(
      await resume.applyPendingResume({ runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, nowIso: NOW }),
    ).toEqual({ outcome: 'refused', key: RESUME_CLI_KEY, reason: 'forge-ambiguous' });
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.prNumber).toBeNull();
    expect(record?.parked).not.toBeNull();
  });

  it('a PR head sharing the first 12 characters but differing later is refused without adoption', async () => {
    const harness = await makeHarness(parkedOpenPrRecord(), [collectedAttempt()], { wireForgeRead: true });
    await conduct(harness, 'parked', NOW);
    await seedSpentOpenPrKey(harness, false);
    const resume = resumeOf(harness);
    await resume.requestResume({ runId: RUN_ID, via: 'cli', entryId: RESUME_ENTRY, nowIso: NOW });
    harness.setForgeReadAnswer({
      outcome: 'found',
      pullRequest: {
        number: 7,
        state: 'open',
        mergeState: 'clean',
        headSha: 'a'.repeat(12) + 'b'.repeat(28),
        headRef: `fleet/${RUN_ID}`,
        isCrossRepository: false,
        headRepositoryOwner: 'example-owner',        baseRef: 'main',
        mergedAtIso: null,
        closedAtIso: null,
        mergeCommitSha: null,
      },
    });
    expect(
      await resume.applyPendingResume({ runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, nowIso: NOW }),
    ).toEqual({ outcome: 'refused', key: RESUME_CLI_KEY, reason: 'forge-ambiguous' });
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.prNumber).toBeNull();
    expect(record?.parked).not.toBeNull();
  });

  it('a crash after the prNumber write repairs without a second save', async () => {
    const harness = await makeHarness(parkedOpenPrRecord({ prNumber: 7 }), [collectedAttempt()], { wireForgeRead: true });
    await conduct(harness, 'parked', NOW);
    await seedSpentOpenPrKey(harness, false);
    const resume = resumeOf(harness);
    await resume.requestResume({ runId: RUN_ID, via: 'cli', entryId: RESUME_ENTRY, nowIso: NOW });
    harness.setForgeReadAnswer(openPullRequestAtHead(7));
    const before = await harness.runRepo.get(RUN_ID);
    expect(
      await resume.applyPendingResume({ runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, nowIso: NOW }),
    ).toEqual({ outcome: 'resumed', to: 'watching-ci', key: RESUME_CLI_KEY });
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.prNumber).toBe(7);
    expect(record?.revision).toBe(before?.revision);
    expect(record?.parked).not.toBeNull();
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'watching-ci' });
  });

  it('a crash after the spent-key result but before the resume-key result repairs without a second save', async () => {
    const harness = await makeHarness(parkedOpenPrRecord({ prNumber: 7 }), [collectedAttempt()], { wireForgeRead: true });
    await conduct(harness, 'parked', NOW);
    await seedSpentOpenPrKey(harness, true);
    const resume = resumeOf(harness);
    await resume.requestResume({ runId: RUN_ID, via: 'cli', entryId: RESUME_ENTRY, nowIso: NOW });
    harness.setForgeReadAnswer(openPullRequestAtHead(7));
    const before = await harness.runRepo.get(RUN_ID);
    const spentResultsBefore = (await harness.runJournal.listForKey(openPrKey())).filter(
      (entry) => entry.kind === 'result' && entry.outcome !== 'ambiguous',
    );
    expect(
      await resume.applyPendingResume({ runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, nowIso: NOW }),
    ).toEqual({ outcome: 'resumed', to: 'watching-ci', key: RESUME_CLI_KEY });
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.prNumber).toBe(7);
    expect(record?.revision).toBe(before?.revision);
    expect(record?.parked).not.toBeNull();
    const spentResultsAfter = (await harness.runJournal.listForKey(openPrKey())).filter(
      (entry) => entry.kind === 'result' && entry.outcome !== 'ambiguous',
    );
    expect(spentResultsAfter).toHaveLength(spentResultsBefore.length);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(
      entries.some(
        (entry) => entry.kind === 'result' && entry.key === RESUME_CLI_KEY && entry.outcome === 'reconciled' && entry.reasonCode === 'resumed',
      ),
    ).toBe(true);
    expect(await advance(harness)).toEqual({ outcome: 'entered', state: 'watching-ci' });
  });

  it('a crash-repair whose spent key settled refused or completed without pr-opened adopts nothing', async () => {
    for (const [outcome, reasonCode] of [
      ['refused', 'forge-refused'],
      ['completed', 'accepted'],
    ] as const) {
      const harness = await makeHarness(parkedOpenPrRecord({ prNumber: 7 }), [collectedAttempt()], { wireForgeRead: true });
      await conduct(harness, 'parked', NOW);
      await appendIntent(harness, openPrKey(), null, NOW);
      await appendResult(harness, openPrKey(), 'ambiguous', 'forge-ambiguous', NOW);
      await appendResult(harness, openPrKey(), outcome, reasonCode, NOW);
      const resume = resumeOf(harness);
      await resume.requestResume({ runId: RUN_ID, via: 'cli', entryId: RESUME_ENTRY, nowIso: NOW });
      harness.setForgeReadAnswer(openPullRequestAtHead(7));
      expect(
        await resume.applyPendingResume({ runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, nowIso: NOW }),
      ).toEqual({ outcome: 'refused', key: RESUME_CLI_KEY, reason: 'forge-ambiguous' });
      const record = await harness.runRepo.get(RUN_ID);
      expect(record?.prNumber).toBe(7);
      expect(record?.parked).not.toBeNull();
      const spentResults = (await harness.runJournal.listForKey(openPrKey())).filter(
        (entry) => entry.kind === 'result' && entry.outcome !== 'ambiguous',
      );
      expect(spentResults).toHaveLength(1);
      expect(spentResults[0]).toMatchObject({ outcome, reasonCode });
      const resumeResults = (await harness.runJournal.listForRun(RUN_ID)).filter(
        (entry) => entry.kind === 'result' && entry.key === RESUME_CLI_KEY,
      );
      expect(resumeResults).toHaveLength(1);
      expect(resumeResults[0]).toMatchObject({ outcome: 'ambiguous', reasonCode: 'forge-ambiguous' });
    }
  });

  it('a repository error reading the attempt fails closed with forge-ambiguous, never a rejection', async () => {
    const harness = await makeHarness(parkedOpenPrRecord(), [collectedAttempt()], { wireForgeRead: true });
    await conduct(harness, 'parked', NOW);
    await seedSpentOpenPrKey(harness, false);
    const resume = resumeOf(harness, {
      attemptRepoOverride: {
        findAttemptById: async () => {
          throw new Error('attempt repository unavailable');
        },
      },
    });
    await resume.requestResume({ runId: RUN_ID, via: 'cli', entryId: RESUME_ENTRY, nowIso: NOW });
    harness.setForgeReadAnswer(openPullRequestAtHead(7));
    await expect(
      resume.applyPendingResume({ runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, nowIso: NOW }),
    ).resolves.toEqual({ outcome: 'refused', key: RESUME_CLI_KEY, reason: 'forge-ambiguous' });
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.prNumber).toBeNull();
    expect(record?.parked).not.toBeNull();
    expect(harness.forgeReadRequests).toHaveLength(0);
  });

  it('a malformed collected head fails closed with forge-ambiguous without a forge read', async () => {
    const harness = await makeHarness(
      parkedOpenPrRecord(),
      [collectedAttempt({ artifacts: { ...COLLECTED_ARTIFACTS, headCommit: 'nothex' } })],
      { wireForgeRead: true },
    );
    await conduct(harness, 'parked', NOW);
    await seedSpentOpenPrKey(harness, false);
    const resume = resumeOf(harness);
    await resume.requestResume({ runId: RUN_ID, via: 'cli', entryId: RESUME_ENTRY, nowIso: NOW });
    harness.setForgeReadAnswer(openPullRequestAtHead(7));
    await expect(
      resume.applyPendingResume({ runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, nowIso: NOW }),
    ).resolves.toEqual({ outcome: 'refused', key: RESUME_CLI_KEY, reason: 'forge-ambiguous' });
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.prNumber).toBeNull();
    expect(record?.parked).not.toBeNull();
    expect(harness.forgeReadRequests).toHaveLength(0);
  });

  it('a resume of the open case without a wired forge read stays parked', async () => {
    const harness = await makeHarness(parkedOpenPrRecord(), [collectedAttempt()], { wireForgeRead: false });
    await conduct(harness, 'parked', NOW);
    await seedSpentOpenPrKey(harness, false);
    const resume = resumeOf(harness, { forgeRead: false, attemptRepo: false });
    await resume.requestResume({ runId: RUN_ID, via: 'cli', entryId: RESUME_ENTRY, nowIso: NOW });
    expect(
      await resume.applyPendingResume({ runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, nowIso: NOW }),
    ).toEqual({ outcome: 'refused', key: RESUME_CLI_KEY, reason: 'forge-ambiguous' });
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.prNumber).toBeNull();
    expect(record?.parked).not.toBeNull();
  });

  it('a stop pending still wins for the open case', async () => {
    const harness = await makeHarness(parkedOpenPrRecord(), [collectedAttempt()], { wireForgeRead: true });
    await conduct(harness, 'parked', NOW);
    await seedSpentOpenPrKey(harness, false);
    const resume = resumeOf(harness);
    await resume.requestResume({ runId: RUN_ID, via: 'cli', entryId: RESUME_ENTRY, nowIso: NOW });
    await harness.runJournal.append({
      ...laneRunIntentEntry(harness.deps.newUlid(), RUN_ID, `${RUN_ID}/stop@cli`, null, LATER),
      mode: 'graceful',
      expectedRevision: 2,
    });
    expect(
      await resume.applyPendingResume({ runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, nowIso: NOW }),
    ).toEqual({ outcome: 'refused', key: RESUME_CLI_KEY, reason: 'stop-pending' });
    const record = await harness.runRepo.get(RUN_ID);
    expect(record?.prNumber).toBeNull();
    expect(record?.parked).not.toBeNull();
    const resumeResults = (await harness.runJournal.listForRun(RUN_ID)).filter(
      (entry) => entry.kind === 'result' && entry.key === RESUME_CLI_KEY,
    );
    expect(resumeResults).toHaveLength(1);
    expect(resumeResults[0]).toMatchObject({ outcome: 'refused', reasonCode: 'stop-pending' });
  });
});

describe('AdvanceLaneRunUseCase carried minors in the open-pr body (GB1)', () => {
  const MINOR_ONLY_FINDINGS = [
    { findingId: 'f-1', severity: 'minor' as const, summary: 'a minor note', filePath: 'src/ex.ts', line: 4 },
    { findingId: 'f-2', severity: 'nit' as const, summary: 'a nit', filePath: null, line: null },
  ];

  function reviewStepKey(step: 'brief-check' | 'pre-merge'): string {
    const built = buildLaneRunStepKey({
      runId: RUN_ID,
      round: 0,
      step,
      seatIndex: 0,
      attemptOrdinal: null,
      head12: HEAD12,
      retry: null,
    });
    expect(built.ok).toBe(true);
    if (!built.ok) {
      throw new Error('fixture must build a ' + step + ' key');
    }
    return built.key;
  }

  const briefCheckKey = (): string => reviewStepKey('brief-check');

  async function appendResultWithDetail(
    harness: Harness,
    key: string,
    reasonCode: Parameters<typeof laneRunResultEntry>[4],
    detail: string | null,
  ): Promise<void> {
    const entry = laneRunResultEntry(harness.deps.newUlid(), RUN_ID, key, 'completed', reasonCode, NOW, detail);
    const appended = await harness.runJournal.append(entry);
    expect(appended.outcome).toBe('appended');
  }

  /** Seed the brief-check intent (with its minted request id) and its final result at the accepted head. */
  async function seedBriefCheckResult(harness: Harness, reasonCode: Parameters<typeof laneRunResultEntry>[4], detail: string | null): Promise<void> {
    await appendIntent(harness, briefCheckKey(), 'review-seeded-1', NOW);
    await appendResultWithDetail(harness, briefCheckKey(), reasonCode, detail);
  }

  type AnyFinding = ReviewRequestFinding;

  function wireReviewReceipt(
    harness: Harness,
    answer: (request: { requestId: string }) => 'found' | 'unavailable' | 'throw',
    findings: readonly AnyFinding[] = MINOR_ONLY_FINDINGS,
  ): void {
    Object.assign(harness.deps, {
      reviewRequest: {
        requestReview: async () => {
          throw new Error('never re-requested');
        },
        findReviewReceipt: async (request: { requestId: string }) => {
          if (answer(request) === 'throw') {
            throw new Error('receipt read exploded');
          }
          if (answer(request) === 'unavailable') {
            return { outcome: 'unavailable', reason: 'unreadable' } as const;
          }
          return {
            outcome: 'found',
            receipt: {
              receiptId: 'rcpt-1',
              requestId: request.requestId,
              kind: 'brief-check',
              reviewerModel: 'review-model-1',
              candidateHeadSha: COMMIT,
              verdict: 'failed',
              findings,
            },
          } as const;
        },
        findLatestReceiptOfKind: async () => ({ outcome: 'not-found' }) as const,
      },
    });
  }

  it('the matching override receipt puts the number of its minors and nits into the Challenge section, and the PR opens', async () => {
    const harness = await openingPrHarness();
    await seedBriefCheckResult(harness, 'review-passed', 'minor-only-findings');
    wireReviewReceipt(harness, () => 'found');
    const result = await advance(harness);
    expect(result).toEqual({ outcome: 'acted', step: 'open-pr', key: openPrKey(), result: 'completed', reasonCode: 'pr-opened' });
    expect(harness.forgeRequests).toHaveLength(1);
    const body = harness.forgeRequests[0]!.body;
    expect(body).toContain(CHALLENGE_THIS);
    expect(body).toContain('- Minor remarks not fixed here: 2\n');
    expect(body).not.toContain('src/ex.ts');
    // The finding summary text never reaches the body.
    expect(body).not.toContain('a minor note');
  });

  it('a non-override brief-check result (no minor-only detail) carries no lines and the PR still opens', async () => {
    const harness = await openingPrHarness();
    await seedBriefCheckResult(harness, 'review-passed', null);
    wireReviewReceipt(harness, () => 'found');
    const result = await advance(harness);
    expect(result).toEqual({ outcome: 'acted', step: 'open-pr', key: openPrKey(), result: 'completed', reasonCode: 'pr-opened' });
    const body = harness.forgeRequests[0]!.body;
    expect(body).toContain(CHALLENGE_THIS);
    expect(body).not.toContain('- [minor]');
    expect(body).not.toContain('Minor remarks not fixed here');
    expect(body).not.toContain('- [nit]');
  });

  it('a receipt read for another request id carries no lines and the PR still opens', async () => {
    const harness = await openingPrHarness();
    await seedBriefCheckResult(harness, 'review-passed', 'minor-only-findings');
    wireReviewReceipt(harness, (request) => (request.requestId === 'review-other' ? 'found' : 'unavailable'), [
      { findingId: 'f-1', severity: 'minor' as const, summary: 'a minor note', filePath: 'src/ex.ts', line: 4 },
    ]);
    const result = await advance(harness);
    expect(result).toEqual({ outcome: 'acted', step: 'open-pr', key: openPrKey(), result: 'completed', reasonCode: 'pr-opened' });
    expect(harness.forgeRequests[0]!.body).not.toContain('- [minor]');
    expect(harness.forgeRequests[0]!.body).not.toContain('Minor remarks not fixed here');
  });

  it('a throwing receipt read contributes no lines and does not prevent opening the PR', async () => {
    const harness = await openingPrHarness();
    await seedBriefCheckResult(harness, 'review-passed', 'minor-only-findings');
    wireReviewReceipt(harness, () => 'throw');
    const result = await advance(harness);
    expect(result).toEqual({ outcome: 'acted', step: 'open-pr', key: openPrKey(), result: 'completed', reasonCode: 'pr-opened' });
    const body = harness.forgeRequests[0]!.body;
    expect(body).toContain(CHALLENGE_THIS);
    expect(body).not.toContain('- [minor]');
    expect(body).not.toContain('Minor remarks not fixed here');
    expect(body).not.toContain('- [nit]');
  });

  it('a receipt mixing a blocker with a minor counts only the minor (the number keeps to minor and nit)', async () => {
    const harness = await openingPrHarness();
    await seedBriefCheckResult(harness, 'review-passed', 'minor-only-findings');
    wireReviewReceipt(harness, () => 'found', [
      { findingId: 'f-1', severity: 'minor' as const, summary: 'a minor note', filePath: 'src/ex.ts', line: 4 },
      { findingId: 'f-2', severity: 'blocker' as const, summary: 'a blocker', filePath: 'src/bad.ts', line: 1 },
    ]);
    const result = await advance(harness);
    expect(result).toEqual({ outcome: 'acted', step: 'open-pr', key: openPrKey(), result: 'completed', reasonCode: 'pr-opened' });
    const body = harness.forgeRequests[0]!.body;
    expect(body).toContain('- Minor remarks not fixed here: 1\n');
    expect(body).not.toContain('src/ex.ts');
    expect(body).not.toContain('src/bad.ts');
  });

  it('a receipt carries a minor whose filePath is app/[id]/page.tsx: the PR still opens and its body omits the minor', async () => {
    const harness = await openingPrHarness();
    await seedBriefCheckResult(harness, 'review-passed', 'minor-only-findings');
    wireReviewReceipt(harness, () => 'found', [
      { findingId: 'f-1', severity: 'minor' as const, summary: 'bracket path', filePath: 'app/[id]/page.tsx', line: 12 },
    ]);
    const result = await advance(harness);
    expect(result).toEqual({ outcome: 'acted', step: 'open-pr', key: openPrKey(), result: 'completed', reasonCode: 'pr-opened' });
    expect(harness.forgeRequests).toHaveLength(1);
    const body = harness.forgeRequests[0]!.body;
    expect(body).toContain(CHALLENGE_THIS);
    expect(body).not.toContain('app/[id]/page.tsx');
    expect(body).not.toContain('- [minor]');
    expect(body).not.toContain('Minor remarks not fixed here');
  });

  it.each([
    ['once when both have the same file, line and text', {}, 1],
    ['twice when the file differs', { filePath: 'src/other.ts' }, 2],
    ['twice when the line differs', { line: 5 }, 2],
    ['twice when the text differs', { summary: 'a minor note.' }, 2],
  ])('counts a minor of two reviews %s', async (_label, patch, expected) => {
    const harness = await openingPrHarness();
    const minor = { findingId: 'f-1', severity: 'minor' as const, summary: 'a minor note', filePath: 'src/ex.ts', line: 4 };
    await seedBriefCheckResult(harness, 'review-passed', 'minor-only-findings');
    const preMergeKey = reviewStepKey('pre-merge');
    await appendIntent(harness, preMergeKey, 'review-seeded-2', NOW);
    await appendResultWithDetail(harness, preMergeKey, 'review-passed', 'minor-only-findings');
    wireReviewReceipt(harness, () => 'found', [minor]);
    Object.assign(harness.deps.reviewRequest!, {
      findLatestReceiptOfKind: async (request: { kind: string }) =>
        request.kind === 'pre-merge'
          ? {
              outcome: 'found',
              receipt: {
                receiptId: 'rcpt-2',
                requestId: 'review-seeded-2',
                kind: 'pre-merge',
                reviewerModel: 'review-model-1',
                candidateHeadSha: COMMIT,
                verdict: 'failed',
                findings: [{ ...minor, findingId: 'f-9', ...patch }],
              },
            }
          : { outcome: 'not-found' },
    });
    const result = await advance(harness);
    expect(result).toEqual({ outcome: 'acted', step: 'open-pr', key: openPrKey(), result: 'completed', reasonCode: 'pr-opened' });
    expect(harness.forgeRequests[0]!.body).toContain(`- Minor remarks not fixed here: ${expected}\n`);
  });

  it('counts the minor of a pre-merge review that its step passed by its scope', async () => {
    const harness = await openingPrHarness();
    const preMergeKey = reviewStepKey('pre-merge');
    await appendIntent(harness, preMergeKey, 'review-seeded-2', NOW);
    await appendResultWithDetail(harness, preMergeKey, 'review-passed', null);
    wireReviewReceipt(harness, () => 'unavailable');
    Object.assign(harness.deps.reviewRequest!, {
      findLatestReceiptOfKind: async (request: { kind: string }) =>
        request.kind === 'pre-merge'
          ? {
              outcome: 'found',
              receipt: {
                receiptId: 'rcpt-2',
                requestId: 'review-seeded-2',
                kind: 'pre-merge',
                reviewerModel: 'review-model-1',
                candidateHeadSha: COMMIT,
                verdict: 'failed',
                clearedByScope: true,
                findings: [
                  { findingId: 'f-1', severity: 'major', summary: 'a cleared defect', filePath: 'src/cleared.ts', line: 1 },
                  { findingId: 'f-2', severity: 'minor', summary: 'a minor note', filePath: 'src/ex.ts', line: 4 },
                ],
              },
            }
          : { outcome: 'not-found' },
    });
    const result = await advance(harness);
    expect(result).toEqual({ outcome: 'acted', step: 'open-pr', key: openPrKey(), result: 'completed', reasonCode: 'pr-opened' });
    const body = harness.forgeRequests[0]!.body;
    expect(body).toContain('- Minor remarks not fixed here: 1\n');
    expect(body).not.toContain('src/ex.ts');
    expect(body).not.toContain('src/cleared.ts');
  });
});

describe('AdvanceLaneRunUseCase follow-ups in the open-pr body', () => {
  const KEPT = 'Remarks kept for later';
  const UNREAD = '- Some earlier reviews could not be read; the run status has the list.\n';
  const kept = (findingId: string, patch: Partial<ReviewRequestFinding> = {}): ReviewRequestFinding => ({
    findingId, severity: 'major', summary: `the text of ${findingId}`, filePath: 'src/kept.ts', line: 7, ...patch,
  });

  const roundKey = (round: number, step: 'accept' | 'code-review', head: string): string => {
    const built = buildLaneRunStepKey({
      runId: RUN_ID, round, step, seatIndex: 0, attemptOrdinal: null, head12: head.slice(0, 12), retry: null,
    });
    if (!built.ok) {
      throw new Error(built.error);
    }
    return built.key;
  };

  /**
   * Opens the pull request of a run whose first review was at another head than the accepted one. Each request id
   * answers its list as follow-ups; `null` cannot be read. Answers the body and the request ids that were read.
   */
  async function openAfter(round: number, answers: Readonly<Record<string, readonly ReviewRequestFinding[] | null>>, minors: readonly ReviewRequestFinding[] = []) {
    const first = collectedAttempt({ artifacts: { ...COLLECTED_ARTIFACTS, headCommit: MOVED_COMMIT } });
    const second = collectedAttempt({ id: 'attempt-example-2', kind: 'fix', fixNumber: 1, priorAttemptId: first.id });
    const record = runRecord({
      round, attemptIds: [first.id, second.id], cursors: { 'first-pass': 0, fix: round > 0 ? 0 : null, review: null },
    });
    const harness = await makeHarness(record, [first, second]);
    for (const [index, attempt] of [first, second].entries()) {
      const key = stepKey({ round: index * round, step: 'prepare', seatIndex: 0, attemptOrdinal: index + 1, head12: null });
      await appendIntent(harness, key, attempt.id, NOW);
      await appendResult(harness, key, 'completed', 'prepared', NOW);
    }
    await conduct(harness, 'opening-pr', NOW);
    for (const [key, id] of [[roundKey(0, 'code-review', MOVED_COMMIT), 'review-first'], [roundKey(round, 'code-review', COMMIT), 'review-second']] as const) {
      await appendIntent(harness, key, id, NOW);
      const detail = answers[id] === undefined ? 'minor-only-findings' : 'follow-up-findings';
      await appendResult(harness, key, 'completed', 'review-passed', NOW, detail);
    }
    await appendIntent(harness, roundKey(round, 'accept', COMMIT), null, NOW);
    await appendResult(harness, roundKey(round, 'accept', COMMIT), 'completed', 'accepted', NOW);
    const reads: string[] = [];
    Object.assign(harness.deps, {
      reviewRequest: {
        findReviewReceipt: async ({ requestId, candidateHeadSha }: { requestId: string; candidateHeadSha: string }) => {
          reads.push(requestId);
          const findings = answers[requestId];
          if (findings === null) {
            throw new Error('receipt read exploded');
          }
          const followUps = findings ?? [];
          return {
            outcome: 'found',
            receipt: {
              receiptId: `rcpt-${requestId}`, requestId, kind: 'code-review', reviewerModel: 'review-model-1', candidateHeadSha,
              verdict: 'failed', findings: [...followUps, ...minors],
              ...(followUps.length > 0 ? { followUpFindingIds: followUps.map(({ findingId }) => findingId) } : {}),
            },
          };
        },
        findLatestReceiptOfKind: async () => ({ outcome: 'not-found' }),
      },
    });
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'open-pr', reasonCode: 'pr-opened' });
    return { body: harness.forgeRequests[0]!.body!, reads };
  }

  it('counts the follow-ups of every round, the same remark of two reviews once', async () => {
    const { body } = await openAfter(1, {
      'review-first': [kept('f-1'), kept('f-2')],
      'review-second': [kept('f-3', { summary: 'the text of f-1' }), kept('f-4'), kept('f-5', { summary: 'the text of f-1', line: 8 })],
    });
    expect(body.endsWith(`${CHALLENGE_THIS}\n- ${KEPT} (not fixed here): 4\n`)).toBe(true);
    expect(body).not.toContain('src/kept.ts');
    expect(body).not.toContain('the text of');
  });

  it('opens the pull request and says that a review could not be read', async () => {
    const { body } = await openAfter(1, { 'review-first': null, 'review-second': [kept('f-1')] });
    expect(body.endsWith(`- ${KEPT} (not fixed here): 1\n${UNREAD}`)).toBe(true);
    const silent = await openAfter(1, { 'review-first': null });
    expect(silent.body.endsWith(`${CHALLENGE_THIS}\n${UNREAD}`)).toBe(true);
  });

  it('says so when the journal names follow-ups that the receipt does not', async () => {
    const { body } = await openAfter(1, { 'review-first': [] });
    expect(body.endsWith(`${CHALLENGE_THIS}\n${UNREAD}`)).toBe(true);
  });

  it('keeps the follow-ups when the text is rendered again without the carried minors', async () => {
    const minor = kept('f-9', { severity: 'minor', filePath: 'app/[id]/page.tsx' });
    const { body } = await openAfter(1, { 'review-first': [kept('f-1')] }, [minor]);
    expect(body).not.toContain('Minor remarks not fixed here');
    expect(body.endsWith(`${CHALLENGE_THIS}\n- ${KEPT} (not fixed here): 1\n`)).toBe(true);
  });

  it('a run without follow-ups, or without a fix round, says nothing about them', async () => {
    const without = await openAfter(1, {});
    expect(without.body.endsWith(`${CHALLENGE_THIS}\n`)).toBe(true);
    expect(without.reads).toContain('review-first');
    const firstRound = await openAfter(0, { 'review-first': [kept('f-1')] });
    expect(firstRound.body.endsWith(`${CHALLENGE_THIS}\n`)).toBe(true);
    expect(firstRound.reads).not.toContain('review-first');
  });
});

describe('CB49: one operator-gated retry of a push', () => {
  const RETRY1 = (): string => stepKey({ round: 0, step: 'push', seatIndex: 0, attemptOrdinal: null, head12: HEAD12, retry: 1 });
  const entryIds = ['01JB0000000000000000000091', '01JB0000000000000000000092'];

  function movedHeadPr(): ReadPullRequestResult {
    const found = openPullRequestAtHead(7);
    if (found.outcome !== 'found') {
      throw new Error('fixture');
    }
    return { outcome: 'found', pullRequest: { ...found.pullRequest, headSha: MOVED_COMMIT } };
  }

  async function parkedPushHarness(parkCount: number): Promise<Harness> {
    const harness = await pushingHarness({ wireForgeRead: true }, runRecord({
      parked: { reason: 'ambiguous', qualifier: 'push', parkedFrom: 'pushing', questionId: null },
      parkCount,
    }));
    await conduct(harness, 'parked', NOW);
    return harness;
  }

  function resumeUseCase(harness: Harness): ResumeLaneRunUseCase {
    return new ResumeLaneRunUseCase({
      runRepo: harness.runRepo,
      runJournal: harness.runJournal,
      newUlid: harness.deps.newUlid,
      forgeRead: harness.deps.forgeRead,
      attemptRepo: harness.attemptRepo,
    });
  }

  async function operatorResume(harness: Harness, ordinal: number): Promise<void> {
    const resume = resumeUseCase(harness);
    const requested = await resume.requestResume({ runId: RUN_ID, via: 'cli', entryId: entryIds[ordinal - 1]!, nowIso: NOW });
    expect(requested.outcome).toBe('resume-recorded');
    const applied = await resume.applyPendingResume({ runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, nowIso: NOW });
    expect(applied.outcome).toBe('resumed');
  }

  async function pushIntentCount(harness: Harness, key: string): Promise<number> {
    const entries = await harness.runJournal.listForRun(RUN_ID);
    return entries.filter((entry) => entry.kind === 'intent' && entry.key === key).length;
  }

  it('a push left uncertain (observed-not-done) is abandoned by the real resume and pushes once under /retry1', async () => {
    const harness = await parkedPushHarness(1);
    harness.setForgeReadAnswer(movedHeadPr());
    await appendIntent(harness, pushKey(), null, NOW);
    await appendResult(harness, pushKey(), 'uncertain', 'observed-not-done', NOW);
    await operatorResume(harness, 1);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries.some((e) => e.kind === 'result' && e.key === pushKey() && e.outcome === 'overtaken' && e.reasonCode === 'intent-abandoned-by-operator')).toBe(true);
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'push', key: RETRY1() });
    expect(harness.forgeRequests).toHaveLength(1);
    expect(await pushIntentCount(harness, pushKey())).toBe(1);
    expect(await pushIntentCount(harness, RETRY1())).toBe(1);
  });

  it('an ambiguous-only push key is abandoned and retried the same way', async () => {
    const harness = await parkedPushHarness(1);
    harness.setForgeReadAnswer(movedHeadPr());
    await appendIntent(harness, pushKey(), null, NOW);
    await appendResult(harness, pushKey(), 'ambiguous', 'forge-ambiguous', NOW);
    await operatorResume(harness, 1);
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'push', key: RETRY1() });
  });

  it('a push whose reconcile proved it done is never abandoned, and nothing is pushed', async () => {
    const harness = await parkedPushHarness(1);
    harness.setForgeReadAnswer(openPullRequestAtHead(7));
    await appendIntent(harness, pushKey(), null, NOW);
    await appendResult(harness, pushKey(), 'ambiguous', 'forge-ambiguous', NOW);
    await appendResult(harness, pushKey(), 'reconciled', 'observed-done', NOW);
    await operatorResume(harness, 1);
    const entries = await harness.runJournal.listForRun(RUN_ID);
    expect(entries.some((e) => e.kind === 'result' && e.reasonCode === 'intent-abandoned-by-operator')).toBe(false);
    await advance(harness);
    expect(harness.forgeRequests).toEqual([]);
    expect(await pushIntentCount(harness, RETRY1())).toBe(0);
  });

  it('an abandoned push whose PR is already at our head gets no retry and no push', async () => {
    const harness = await parkedPushHarness(1);
    harness.setForgeReadAnswer(openPullRequestAtHead(7));
    await appendIntent(harness, pushKey(), null, NOW);
    await appendResult(harness, pushKey(), 'uncertain', 'unobservable', NOW);
    await operatorResume(harness, 1);
    await advance(harness);
    expect(harness.forgeRequests).toEqual([]);
    expect(harness.grantRequests).toEqual([]);
    expect(await pushIntentCount(harness, RETRY1())).toBe(0);
  });

  it('a second ambiguity after /retry1 parks and a later resume mints no /retry2', async () => {
    const harness = await parkedPushHarness(1);
    harness.setForgeReadAnswer(movedHeadPr());
    await appendIntent(harness, pushKey(), null, NOW);
    await appendResult(harness, pushKey(), 'uncertain', 'observed-not-done', NOW);
    await operatorResume(harness, 1);
    harness.setForgeAnswer({ outcome: 'refused', reason: FORGE_REASON, forgeAmbiguous: true });
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'push', key: RETRY1() });
    await advance(harness); // reconcile: PR still at the moved head
    await advance(harness); // parks
    expect((await harness.runRepo.get(RUN_ID))?.parked?.qualifier).toBe('push');
    await operatorResume(harness, 2);
    await advance(harness);
    await advance(harness);
    expect(harness.forgeRequests).toHaveLength(1);
    const retry2 = `${pushKey()}/retry2`;
    expect(await pushIntentCount(harness, retry2)).toBe(0);
  });
});
