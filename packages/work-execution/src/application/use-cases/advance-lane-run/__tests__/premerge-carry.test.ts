/**
 * U6: a Tier 2 premerge release carries across a base-merge head move. When the
 * merge train merges `main` into the PR (strict up-to-date ruleset) the PR head
 * moves off the reviewed lane head; the run carries the owner receipt's release
 * to the new head only when the new head is the reviewed head plus a clean merge
 * of the base, the PR's own paths equal the lane's, and CI on it is green. Every
 * other move is refused (the run parks `branch-behind`), and unanswered evidence
 * keeps waiting. Every store is in-memory; no forge, no subprocess, no network.
 */

import { ForgeEvidenceAdapter, InspectHeadCiStateUseCase } from '@fleet/evidence-and-acceptance';
import { describe, expect, it } from 'vitest';

import type { AttemptRecord, CollectedAttemptArtifacts, WorkOrderRecord } from '../../../../domain/execution-records.js';
import { LaneRun } from '../../../../domain/entities/LaneRun.js';
import type { LaneRunRecord } from '../../../../domain/lane-run-records.js';
import { laneRunPremergeKey } from '../../../../domain/lane-run-keys.js';
import { decideConductorReviewOutcome } from '../../../../domain/lane-run-decider.js';
import { laneRunConductEntry, laneRunIntentEntry, laneRunResultEntry } from '../../../../domain/lane-run-step-facts.js';
import type { AdvanceLaneRunDependencies } from '../../AdvanceLaneRunUseCase.use-case.js';
import { AdvanceLaneRunUseCase } from '../../AdvanceLaneRunUseCase.use-case.js';
import type { AcceptanceReceiptsResult } from '../../../ports/out/AcceptanceAssessmentPort.out-port.js';
import type {
  ConductorForgeGrantRequest,
  ConductorForgeGrantResult,
} from '../../../ports/out/ConductorForgeGrantPort.out-port.js';
import type {
  ExecuteAuthorizedForgeActionRequest,
  ExecuteAuthorizedForgeActionResult,
} from '../../../ports/in/ExecuteAuthorizedForgeActionPort.in-port.js';
import type { FindLatestReceiptOfKindResult } from '../../../ports/out/ReviewRequestPort.out-port.js';
import type { PremergeMode } from '../../../../domain/lane-run-transitions.js';
import { LaneRunRepositoryAdapter } from '../../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { AttemptRepositoryAdapter } from '../../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { CiFailureDetailsAdapter } from '../../../../infrastructure/adapters/CiFailureDetailsAdapter.adapter.js';
import { CiStateAdapter } from '../../../../infrastructure/adapters/CiStateAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-11-25T10:00:00.000Z';
const LATER = '2026-11-25T10:00:01.000Z';
const LEASE_UNTIL = '2026-11-25T10:05:00.000Z';
const HOLDER = 'driver';
const COMMIT = 'a'.repeat(40);
const HEAD12 = 'a'.repeat(12);
const OTHER_COMMIT = 'b'.repeat(40);
const NEW_HEAD = OTHER_COMMIT;
const NEW_HEAD12 = NEW_HEAD.slice(0, 12);
const MAIN_PARENT = 'c'.repeat(40);
const TREE = 'd'.repeat(40);
const BASE_SHA = 'e'.repeat(40);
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

function premergeKey(head12: string = HEAD12): string {
  const built = laneRunPremergeKey(RUN_ID, 0, head12);
  expect(built.ok).toBe(true);
  if (!built.ok) {
    throw new Error('fixture must build a premerge key');
  }
  return built.key;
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
  readonly deps: AdvanceLaneRunDependencies;
  setReceiptAnswer(answer: FindLatestReceiptOfKindResult | 'throw'): void;
  setForgeAnswer(answer: ExecuteAuthorizedForgeActionResult | 'throw'): void;
  setGrantAnswer(answer: ConductorForgeGrantResult | 'throw'): void;
  setReceiptsAnswer(answer: AcceptanceReceiptsResult | 'throw'): void;
}

async function makeHarness(
  record: LaneRunRecord,
  attempts: readonly AttemptRecord[],
  options: { readonly premergeMode?: unknown; readonly prHeadSha?: string } = {},
): Promise<Harness> {
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attemptRepo = new AttemptRepositoryAdapter();
  const executionJournal = new ExecutionJournalAdapter();
  const grantRequests: ConductorForgeGrantRequest[] = [];
  const forgeRequests: ExecuteAuthorizedForgeActionRequest[] = [];
  const receiptRequests: { attemptId: string; candidateHeadSha: string; kind: string }[] = [];
  let receiptAnswer: FindLatestReceiptOfKindResult | 'throw' = { outcome: 'not-found' };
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
          headSha: options.prHeadSha ?? COMMIT,
          headRef: BRANCH,
          isCrossRepository: false,
          headRepositoryOwner: 'owner-example',
          baseRef: 'main',
          mergedAtIso: null,
          closedAtIso: null,
          mergeCommitSha: null,
        },
      }),
      isConfigured: () => true,
      listOpenPullRequestsByBase: async () => ({ outcome: 'unavailable' as const, reason: 'not-used' }),
    },
    ciState: {
      readHeadCiState: async (request) => ({ headSha: request.headSha, state: 'passed', reason: 'read' }),
    },
    enqueueMerge: {
      enqueue: async () => ({ outcome: 'refused', reason: 'invalid-head' }),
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
): Promise<void> {
  const entry = laneRunResultEntry(harness.deps.newUlid(), RUN_ID, key, outcome, reasonCode, recordedAtIso);
  const appended = await harness.runJournal.append(entry);
  expect(appended.outcome).toBe('appended');
}

/** A `merging` run accepted at the collected head, PR open at the head. */
async function mergingHarness(
  options: { readonly premergeMode?: unknown; readonly prHeadSha?: string } = {},
  record: LaneRunRecord = runRecord(),
): Promise<Harness> {
  const harness = await makeHarness(record, [attemptFixture()], options);
  await conduct(harness, 'merging', NOW);
  await appendIntent(harness, acceptKey(), null, NOW);
  await appendResult(harness, acceptKey(), 'completed', 'accepted', NOW);
  return harness;
}


/** The owner receipt object: `requestId === null` at the exact head (manual receipts carry no request id). */
function ownerReceiptObject(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    receiptId: RECEIPT_ID,
    requestId: null,
    kind: 'pre-merge',
    reviewerModel: 'owner',
    candidateHeadSha: COMMIT,
    verdict: 'passed',
    findings: [],
    ...overrides,
  };
}

/** An owner receipt: `requestId === null` at the exact head (manual receipts carry no request id). */
function ownerReceipt(overrides: Record<string, unknown> = {}): FindLatestReceiptOfKindResult {
  return { outcome: 'found', receipt: ownerReceiptObject(overrides) as never };
}

/** An automated receipt: the review request's own id, never null. */
function automatedReceipt(overrides: Record<string, unknown> = {}): FindLatestReceiptOfKindResult {
  return ownerReceipt({ requestId: 'review-example-1', reviewerModel: 'reviewer-example-1', ...overrides });
}



const successStatuses = (harness: Harness): (string | undefined)[] =>
  harness.forgeRequests.map((request) => request.status?.state).filter((state) => state === 'success');


import type {
  ReceiptCarryEvidencePort,
  ReceiptCarryEvidenceResult,
} from '../../../ports/out/ReceiptCarryEvidencePort.out-port.js';

type Evidence = Extract<ReceiptCarryEvidenceResult, { ok: true }>;

function cleanEvidence(overrides: Partial<Evidence> = {}): ReceiptCarryEvidenceResult {
  return {
    ok: true,
    newHeadParents: [COMMIT, MAIN_PARENT],
    secondParentOnBase: true,
    mainRangeBaseSha: BASE_SHA,
    automaticMergeTreeSha: TREE,
    newHeadTreeSha: TREE,
    prChangedPaths: ['src/example.ts'],
    ...overrides,
  };
}

interface CarryRig {
  readonly harness: Harness;
  /** Move the open PR's head from the next read on, with the carry evidence that head answers. */
  movePrHead(headSha: string, evidence: ReceiptCarryEvidenceResult): void;
  /** Retarget the open PR to another base branch from the next read on. */
  setBaseRef(baseRef: string): void;
  readonly evidenceCalls: { count: number };
  run(nowIso?: string): ReturnType<typeof advance>;
}

/** A merging Tier 2 run whose PR head moved to NEW_HEAD, with the owner receipt at the reviewed head. */
async function carryRig(options: {
  readonly evidence?: ReceiptCarryEvidenceResult | 'throw' | 'absent';
  readonly ci?: 'passed' | 'failed' | 'pending' | 'unknown';
  readonly lanePaths?: readonly string[] | null;
  readonly prBaseRef?: string;
  readonly tier?: 1 | 2;
  /** The CI ports of the run, in place of the plain `ci` answer. */
  readonly forge?: Partial<Pick<
    AdvanceLaneRunDependencies,
    'ciState' | 'ciFailureDetails' | 'readCiRule' | 'attestAllowOldQualityFindings' | 'autoMergeEnabled' | 'enqueueMerge' | 'mergeQueue'
  >>;
} = {}): Promise<CarryRig> {
  const harness = await mergingHarness({ premergeMode: 'auto-attest', prHeadSha: NEW_HEAD }, runRecord({ prNumber: 7, tier: options.tier ?? 2 }));
  harness.setReceiptAnswer(ownerReceipt());
  const evidenceCalls = { count: 0 };
  let evidence = options.evidence ?? cleanEvidence();
  let movedHeadSha: string | undefined;
  const port: ReceiptCarryEvidencePort = {
    readCarryEvidence: async () => {
      evidenceCalls.count += 1;
      if (evidence === 'throw') {
        throw new Error('mirror unavailable');
      }
      return evidence === 'absent' ? cleanEvidence() : evidence;
    },
  };
  const ci = options.ci ?? 'passed';
  const lanePaths = options.lanePaths === undefined ? ['src/example.ts'] : options.lanePaths;
  const forgeRead = harness.deps.forgeRead!;
  let baseRef = options.prBaseRef;
  const deps: AdvanceLaneRunDependencies = {
    ...harness.deps,
    forgeRead: {
      ...forgeRead,
      readPullRequest: async (request) => {
        const read = await forgeRead.readPullRequest(request);
        return read.outcome === 'found'
          ? {
              ...read,
              pullRequest: {
                ...read.pullRequest,
                ...(baseRef === undefined ? {} : { baseRef }),
                ...(movedHeadSha === undefined ? {} : { headSha: movedHeadSha }),
              },
            }
          : read;
      },
    },
    ...(evidence === 'absent' ? {} : { receiptCarryEvidence: port, repositoryDigest: '0123456789ab' }),
    artifactPort: { ...harness.deps.artifactPort, readChangedPaths: async () => lanePaths },
    ciState: { readHeadCiState: async (request) => ({ headSha: request.headSha, state: ci, reason: 'read' }) },
    ...options.forge,
  };
  return {
    harness,
    evidenceCalls,
    movePrHead: (headSha, nextEvidence) => {
      movedHeadSha = headSha;
      evidence = nextEvidence;
    },
    setBaseRef: (next) => {
      baseRef = next;
    },
    run: (nowIso = LATER) =>
      new AdvanceLaneRunUseCase(deps).advanceLaneRun({
        runId: RUN_ID,
        lease: { holderId: HOLDER, fence: 1 },
        halted: false,
        nowIso,
      }),
  };
}

const carriedKey = (): string => premergeKey(NEW_HEAD12);

describe('premerge carry (U6): the Tier 2 release across a base-merge head move', () => {
  it('carries on a clean base merge', async () => {
    const rig = await carryRig();
    const posted = await rig.run();
    expect(posted).toEqual({
      outcome: 'acted',
      step: 'premerge',
      key: carriedKey(),
      result: 'completed',
      reasonCode: 'premerge-success',
    });
    // The status, the grant and the action are all pinned to the PR head; the
    // action names the reviewed head it was carried from.
    expect(rig.harness.forgeRequests).toHaveLength(1);
    expect(rig.harness.forgeRequests[0]).toMatchObject({
      kind: 'post-status',
      expectedHeadSha: NEW_HEAD,
      carriedFromHeadSha: COMMIT,
      status: { context: 'premerge', state: 'success' },
    });
    expect(rig.harness.grantRequests).toHaveLength(1);
    expect(rig.harness.grantRequests[0]!.expectedHeadSha).toBe(NEW_HEAD);
    // The auditable carry fact: on the carried head's premerge intent.
    const entries = await rig.harness.runJournal.listForRun(RUN_ID);
    const intent = entries.find((entry) => entry.kind === 'intent' && entry.key === carriedKey());
    expect(intent?.carry).toMatchObject({
      attemptId: 'attempt-example-1',
      fromHeadSha: COMMIT,
      toHeadSha: NEW_HEAD,
      mainParentSha: MAIN_PARENT,
      mainRangeBaseSha: BASE_SHA,
      changedPaths: ['src/example.ts'],
      reason: 'base-merge-clean',
    });
  });

  it('carry is journalled with from-head and to-head', async () => {
    const rig = await carryRig();
    await rig.run();
    const entries = await rig.harness.runJournal.listForRun(RUN_ID);
    const carried = entries.filter((entry) => entry.carry !== undefined && entry.carry !== null);
    expect(carried).toHaveLength(1);
    expect(carried[0]!.carry!.fromHeadSha).toBe(COMMIT);
    expect(carried[0]!.carry!.toHeadSha).toBe(NEW_HEAD);
  });

  it('refuses a conflict-resolved merge', async () => {
    const rig = await carryRig({ evidence: cleanEvidence({ newHeadTreeSha: 'f'.repeat(40) }) });
    expect(await rig.run()).toMatchObject({ outcome: 'parked', reason: 'branch-behind' });
    expect(successStatuses(rig.harness)).toHaveLength(0);
    expect(rig.harness.forgeRequests).toHaveLength(0);
  });

  it('refuses a lane-authored change', async () => {
    const rig = await carryRig({ evidence: cleanEvidence({ prChangedPaths: ['src/example.ts', 'src/lane-authored.ts'] }) });
    expect(await rig.run()).toMatchObject({ outcome: 'parked', reason: 'branch-behind' });
    expect(successStatuses(rig.harness)).toHaveLength(0);
    expect(rig.harness.forgeRequests).toHaveLength(0);
  });

  it('refuses a non-merge head move', async () => {
    const rig = await carryRig({ evidence: cleanEvidence({ newHeadParents: [COMMIT] }) });
    expect(await rig.run()).toMatchObject({ outcome: 'parked', reason: 'branch-behind' });
    expect(rig.harness.forgeRequests).toHaveLength(0);
  });

  it("refuses when the first parent isn't the reviewed head", async () => {
    const rig = await carryRig({ evidence: cleanEvidence({ newHeadParents: [MAIN_PARENT, COMMIT] }) });
    expect(await rig.run()).toMatchObject({ outcome: 'parked', reason: 'branch-behind' });
    expect(rig.harness.forgeRequests).toHaveLength(0);
  });

  it('refuses when the open PR targets another base than the run, without reading the evidence', async () => {
    const rig = await carryRig({ prBaseRef: 'chain/other' });
    expect(await rig.run()).toMatchObject({ outcome: 'parked', reason: 'branch-behind' });
    expect(rig.evidenceCalls.count).toBe(0);
    expect(rig.harness.forgeRequests).toHaveLength(0);
  });

  it('refuses to replay a journalled carry once the PR was retargeted to another base', async () => {
    const rig = await carryRig();
    expect(await rig.run()).toMatchObject({ outcome: 'acted', reasonCode: 'premerge-success' });
    rig.setBaseRef('chain/other');
    expect(await rig.run()).toMatchObject({ outcome: 'parked', reason: 'branch-behind' });
    expect(rig.harness.forgeRequests).toHaveLength(1);
  });

  it('refuses with red CI', async () => {
    const rig = await carryRig({ ci: 'failed' });
    expect(await rig.run()).toMatchObject({ outcome: 'parked', reason: 'branch-behind' });
    expect(rig.harness.forgeRequests).toHaveLength(0);
  });

  it('keeps waiting premerge-pending, not parking, while CI is pending or the evidence is unavailable', async () => {
    for (const rig of [
      await carryRig({ ci: 'pending' }),
      await carryRig({ evidence: 'throw' }),
      await carryRig({ evidence: 'absent' }),
      await carryRig({ evidence: { ok: false, reason: 'refused', code: 'no-mirror' } }),
      await carryRig({ lanePaths: null }),
    ]) {
      expect(await rig.run()).toEqual({ outcome: 'waiting', reason: 'premerge-pending' });
      expect(successStatuses(rig.harness)).toHaveLength(0);
    }
  });

  it('idempotent re-post', async () => {
    const rig = await carryRig();
    await rig.run();
    const second = await rig.run();
    // Success is already recorded at the carried head: nothing is posted again,
    // no second grant, no second carry intent, and the git evidence is not read again.
    expect(second).not.toMatchObject({ step: 'premerge' });
    expect(rig.harness.forgeRequests).toHaveLength(1);
    expect(rig.harness.grantRequests).toHaveLength(1);
    expect(rig.evidenceCalls.count).toBe(1);
    const entries = await rig.harness.runJournal.listForRun(RUN_ID);
    expect(entries.filter((entry) => entry.kind === 'intent' && entry.key === carriedKey())).toHaveLength(1);
    expect(entries.filter((entry) => entry.carry !== undefined && entry.carry !== null)).toHaveLength(1);
  });

  it('settles a pending post made at the reviewed head as overtaken, then posts at the carried head', async () => {
    // The pending post (made before the owner receipt, at the reviewed head) is
    // the intent that used to wait forever once the train moved the head.
    const harness = await mergingHarness({ premergeMode: 'auto-attest' });
    await advance(harness);
    expect(harness.forgeRequests[0]!.status?.state).toBe('pending');
    const moved = await carryRig();
    // Reuse the pending journal on the moved-head rig: copy its entries.
    for (const entry of await harness.runJournal.listForRun(RUN_ID)) {
      if (entry.kind === 'intent' && entry.key === premergeKey()) {
        await moved.harness.runJournal.append(entry);
      }
    }
    const settled = await moved.run();
    expect(settled).toMatchObject({ outcome: 'acted', step: 'premerge', key: premergeKey(), result: 'overtaken' });
    const posted = await moved.run();
    expect(posted).toMatchObject({ outcome: 'acted', step: 'premerge', key: carriedKey(), reasonCode: 'premerge-success' });
    expect(moved.harness.forgeRequests).toHaveLength(1);
    expect(moved.harness.forgeRequests[0]).toMatchObject({ expectedHeadSha: NEW_HEAD, carriedFromHeadSha: COMMIT });
  });

  describe('a recorded refusal at a carried head is read at that head only', () => {
    const THIRD_HEAD = '9'.repeat(40);

    /** The reviewed head's pending post overtaken, then the carried post refused by the forge action. */
    async function refusedAtCarriedHead(): Promise<CarryRig> {
      const rig = await carryRig();
      await appendIntent(rig.harness, premergeKey(), 'forge-pending', NOW);
      expect(await rig.run()).toMatchObject({ key: premergeKey(), result: 'overtaken' });
      rig.harness.setForgeAnswer({ outcome: 'refused', reason: 'refused' });
      expect(await rig.run()).toMatchObject({ key: carriedKey(), result: 'refused', reasonCode: 'forge-refused' });
      return rig;
    }

    it('parks step-refused while the PR stays at the refused head, and posts nothing again', async () => {
      const rig = await refusedAtCarriedHead();
      expect(await rig.run()).toMatchObject({ outcome: 'parked', reason: 'step-refused' });
      expect(rig.harness.forgeRequests).toHaveLength(1);
    });

    it('parks branch-behind, not step-refused, once the PR moved on to a head with no carry', async () => {
      const rig = await refusedAtCarriedHead();
      rig.movePrHead(THIRD_HEAD, cleanEvidence({ newHeadParents: [NEW_HEAD, MAIN_PARENT] }));
      expect(await rig.run()).toMatchObject({ outcome: 'parked', reason: 'branch-behind' });
      expect(rig.harness.forgeRequests).toHaveLength(1);
    });

    it('waits, not parks, while the evidence for the newer head is unavailable', async () => {
      const rig = await refusedAtCarriedHead();
      rig.movePrHead(THIRD_HEAD, { ok: false, reason: 'refused', code: 'no-mirror' });
      expect(await rig.run()).toEqual({ outcome: 'waiting', reason: 'premerge-pending' });
      expect(rig.harness.forgeRequests).toHaveLength(1);
    });

    it('posts at a newer head that itself carries from the reviewed head', async () => {
      const rig = await refusedAtCarriedHead();
      rig.harness.setForgeAnswer({ outcome: 'executed', headSha: THIRD_HEAD });
      rig.movePrHead(THIRD_HEAD, cleanEvidence());
      expect(await rig.run()).toMatchObject({
        outcome: 'acted',
        key: premergeKey(THIRD_HEAD.slice(0, 12)),
        reasonCode: 'premerge-success',
      });
      expect(rig.harness.forgeRequests).toHaveLength(2);
    });

    it('still parks step-refused when the PR is back at the reviewed head, whose key is spent', async () => {
      const rig = await refusedAtCarriedHead();
      rig.movePrHead(COMMIT, cleanEvidence());
      expect(await rig.run()).toMatchObject({ outcome: 'parked', reason: 'step-refused' });
      expect(rig.harness.forgeRequests).toHaveLength(1);
    });
  });

  it('a carried release without the owner receipt at the reviewed head still waits', async () => {
    const rig = await carryRig();
    rig.harness.setReceiptAnswer(automatedReceipt());
    const result = await rig.run();
    expect(result).toEqual({ outcome: 'waiting', reason: 'premerge-pending' });
    expect(successStatuses(rig.harness)).toHaveLength(0);
  });
});

describe('a red quality check at the moved head, read through the real CI readers', () => {
  const SONAR = 'SonarCloud Code Analysis';
  interface Check {
    readonly name: string;
    readonly conclusion: 'SUCCESS' | 'FAILURE' | 'CANCELLED' | 'SKIPPED' | 'NEUTRAL' | null;
    readonly required?: boolean | null;
    readonly app?: string;
  }
  const check = (name: string, conclusion: Check['conclusion'], over: Partial<Check> = {}): Check => ({ name, conclusion, ...over });
  const redQuality = (over: Partial<Check> = {}): Check => check(SONAR, 'FAILURE', { app: 'sonarqubecloud', required: false, ...over });
  /** The checks as they stood when the merge train had just merged the base: nothing red but the quality check. */
  const JUST_MERGED: readonly Check[] = [
    check('check', 'SUCCESS'), check('sync', 'SUCCESS'), check('build', 'SKIPPED'),
    check('build-test', null), check('tests (cli)', null), check('e2e', null), redQuality(),
  ];
  const ENDED: readonly Check[] = [
    check('check', 'SUCCESS'), check('sync', 'SUCCESS'), check('build', 'SKIPPED'),
    check('build-test', 'SUCCESS'), check('tests (cli)', 'SUCCESS'), check('e2e', 'SUCCESS'),
    check('gate', 'SUCCESS', { required: true }), redQuality(),
  ];
  const BUCKETS = { SUCCESS: 'pass', FAILURE: 'fail', CANCELLED: 'cancel', SKIPPED: 'skipping', NEUTRAL: 'skipping' } as const;
  const OLD_LINE = 40;
  const CHANGED_LINE = 2;

  interface ForgeAnswers {
    readonly checks: readonly Check[];
    /** The line of the one finding. */
    readonly findingLine?: number;
    /** What the failure details read meets instead of the checks. */
    readonly rollup?: 'refused' | 'throw' | 'truncated' | 'another-commit';
    readonly rule?: 'absent' | 'named-app';
    /** The head the pull request has when the changed lines are read. */
    readonly movedTo?: string;
    /** `policy.conductor.attestAllowOldQualityFindings`; on unless a test says otherwise. */
    readonly setting?: boolean | 'absent';
    /** The head the checks are of; the moved head unless a test says otherwise. */
    readonly head?: string;
  }

  /** The production readers over one recorded set of forge answers; no process, no network. */
  function forgeOf(answers: ForgeAnswers) {
    const ok = (value: unknown) => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: '' });
    const nodes = answers.checks.map(({ name, conclusion, required, app }, index) => ({
      __typename: 'CheckRun', databaseId: index + 1, name, status: conclusion === null ? 'IN_PROGRESS' : 'COMPLETED', conclusion,
      title: '', isRequired: required === undefined ? false : required, checkSuite: { app: { slug: app ?? 'github-actions' } },
      summary: name === SONAR ? 'Failed conditions  \n![](https://example.test/f.svg \'\') [B Maintainability Rating on New Code](https://example.test/i) (required ≥ A)' : null,
    }));
    const runGh = async (args: readonly string[]) => {
      const call = args.join(' ');
      if (args[0] === 'pr') {
        return ok(answers.checks.map(({ name, conclusion }) => ({ name, bucket: conclusion === null ? 'pending' : BUCKETS[conclusion] })));
      }
      if (call.includes('statusCheckRollup')) {
        if (answers.rollup === 'throw') {
          throw new Error('forge down');
        }
        return answers.rollup === 'refused'
          ? { exitCode: 1, stdout: '', stderr: '' }
          : ok({ data: { repository: { object: {
            oid: answers.rollup === 'another-commit' ? MAIN_PARENT : answers.head ?? NEW_HEAD,
            statusCheckRollup: { contexts: { pageInfo: { hasNextPage: answers.rollup === 'truncated' }, nodes } },
          } } } });
      }
      if (call.includes('/annotations')) {
        return ok([{ path: 'src/example.ts', start_line: answers.findingLine ?? OLD_LINE, end_line: answers.findingLine ?? OLD_LINE, message: 'a finding' }]);
      }
      if (call.includes('/pulls/7/files')) {
        return ok([{ filename: 'src/example.ts', patch: '@@ -1,2 +1,3 @@\n one\n+two\n three' }]);
      }
      if (call.includes('/pulls/7')) {
        return { exitCode: 0, stdout: `${answers.movedTo ?? answers.head ?? NEW_HEAD}\n`, stderr: '' };
      }
      return call.endsWith('/pulls') ? ok([{ number: 7, state: 'open', head: { sha: args[1]?.split('/')[4] } }]) : { exitCode: 1, stdout: '', stderr: '' };
    };
    const forgeEvidence = new ForgeEvidenceAdapter({ owner: 'owner-example', repo: 'repo-example', runGh });
    const inspect = new InspectHeadCiStateUseCase({ forgeEvidence });
    return {
      ciState: new CiStateAdapter({ inspectHeadCiState: (request) => inspect.inspectHeadCiState(request) }),
      ciFailureDetails: new CiFailureDetailsAdapter({ owner: 'owner-example', repo: 'repo-example', runGh }),
      ...(answers.rule === 'absent' ? {} : {
        readCiRule: async () => ({
          mustPass: ['gate'],
          ...(answers.rule === 'named-app' ? { mustPassApps: [{ context: 'gate', appSlug: 'github-actions' }] } : {}),
        }),
      }),
      ...(answers.setting === 'absent' ? {} : { attestAllowOldQualityFindings: answers.setting ?? true }),
    };
  }
  const runWith = async (answers: ForgeAnswers, evidence = cleanEvidence()) => {
    const rig = await carryRig({ forge: forgeOf(answers), evidence });
    const result = await rig.run();
    return { rig, result };
  };
  const PARKED = { outcome: 'parked', reason: 'branch-behind' };
  const PENDING = { outcome: 'waiting', reason: 'premerge-pending' };
  const UNREADABLE = { outcome: 'waiting', reason: 'quality-check-unreadable' };

  it('waits, not parks, while the other checks of the head still run, whatever the setting and the finding', async () => {
    for (const setting of [true, false, 'absent'] as const) {
      for (const findingLine of [OLD_LINE, CHANGED_LINE]) {
        const { rig, result } = await runWith({ checks: JUST_MERGED, setting, findingLine });
        expect(result).toEqual(PENDING);
        expect(rig.harness.forgeRequests).toHaveLength(0);
      }
    }
    const gateFirst = [...JUST_MERGED, check('gate', 'SUCCESS', { required: true })];
    expect((await runWith({ checks: gateFirst })).result).toEqual(PENDING);
  });

  it('parks once every check ended while the setting is off or absent', async () => {
    for (const setting of [false, 'absent'] as const) {
      const { rig, result } = await runWith({ checks: ENDED, setting });
      expect(result, String(setting)).toMatchObject(PARKED);
      expect(rig.harness.forgeRequests).toHaveLength(0);
    }
  });

  it('with the setting on, carries once every check ended, the gate passed and the finding is on an old line', async () => {
    const { rig, result } = await runWith({ checks: ENDED });
    expect(result).toMatchObject({ outcome: 'acted', step: 'premerge', key: carriedKey(), reasonCode: 'premerge-success' });
    expect(rig.harness.forgeRequests[0]).toMatchObject({ expectedHeadSha: NEW_HEAD, carriedFromHeadSha: COMMIT });
  });

  it('waits while a check of the CI rule is not shown to have passed, or the rule is not known', async () => {
    const withGate = (gate: readonly Check[]) => [...ENDED.filter(({ name }) => name !== 'gate'), ...gate];
    expect((await runWith({ checks: withGate([]) })).result).toEqual(UNREADABLE);
    expect((await runWith({ checks: withGate([check('gate', 'SKIPPED', { required: true })]) })).result).toEqual(UNREADABLE);
    expect((await runWith({ checks: ENDED, rule: 'absent' })).result).toEqual(UNREADABLE);
  });

  it('takes the gate only from the app the rule names', async () => {
    const otherApp = ENDED.map((entry) => (entry.name === 'gate' ? check('gate', 'SUCCESS', { required: true, app: 'another-app' }) : entry));
    expect((await runWith({ checks: ENDED, rule: 'named-app' })).result).toMatchObject({ outcome: 'acted' });
    expect((await runWith({ checks: otherApp, rule: 'named-app' })).result).toEqual(UNREADABLE);
  });

  it('parks once every check ended and a finding is on a changed line, or a check is neutral', async () => {
    expect((await runWith({ checks: ENDED, findingLine: CHANGED_LINE })).result).toMatchObject(PARKED);
    expect((await runWith({ checks: [...ENDED, check('optional', 'NEUTRAL')] })).result).toMatchObject(PARKED);
  });

  it('waits with its own reason when the forge does not say whether the check is required', async () => {
    const checks = [...ENDED.filter(({ name }) => name !== SONAR), redQuality({ required: null })];
    expect((await runWith({ checks })).result).toEqual(UNREADABLE);
  });

  it('waits with its own reason when the details are unreadable, cut short or of another commit, or the pull request moved', async () => {
    for (const rollup of ['refused', 'throw', 'truncated', 'another-commit'] as const) {
      expect((await runWith({ checks: ENDED, rollup })).result, rollup).toEqual(UNREADABLE);
    }
    expect((await runWith({ checks: ENDED, movedTo: '9'.repeat(40) })).result).toEqual(UNREADABLE);
  });

  describe('the wait on an unreadable answer', () => {
    const at = (minute: number) => new Date(Date.parse(LATER) + minute * 60_000).toISOString();
    const unreadableRig = () => carryRig({ forge: forgeOf({ checks: ENDED, rollup: 'refused' }) });

    /** One pass at that minute, the driver's lease renewed as it does between passes. */
    const passAt = async (rig: CarryRig, minute: number) => {
      const nowIso = at(minute);
      const leaseUntilIso = new Date(Date.parse(nowIso) + 5 * 60_000).toISOString();
      expect((await rig.harness.runRepo.renewLease(RUN_ID, { holderId: HOLDER, fence: 1, nowIso, leaseUntilIso })).outcome).toBe('saved');
      return rig.run(nowIso);
    };
    const streakOf = async (rig: CarryRig) => (await rig.harness.runRepo.get(RUN_ID))?.ciUnreadable ?? null;

    it('ends in the park after enough reads and enough time, and the count is cleared', async () => {
      const rig = await unreadableRig();
      for (let read = 0; read < 10; read += 1) {
        expect(await passAt(rig, read * 2)).toEqual(UNREADABLE);
      }
      expect(await streakOf(rig)).toEqual({ head12: NEW_HEAD12, count: 10, firstUnknownAtIso: at(0) });
      expect(await passAt(rig, 20)).toMatchObject(PARKED);
      expect(await streakOf(rig)).toBeNull();
    });

    it('does not end on time alone', async () => {
      const rig = await unreadableRig();
      for (let read = 0; read < 7; read += 1) {
        expect(await passAt(rig, read * 4)).toEqual(UNREADABLE);
      }
    });

    it('starts again after a readable answer and at another head', async () => {
      const rig = await unreadableRig();
      await passAt(rig, 0);
      rig.movePrHead(NEW_HEAD, { ok: false, reason: 'refused', code: 'no-mirror' });
      expect(await passAt(rig, 1)).toEqual(PENDING);
      expect(await streakOf(rig)).toBeNull();
      rig.movePrHead(NEW_HEAD, cleanEvidence());
      await passAt(rig, 2);
      rig.movePrHead('9'.repeat(40), cleanEvidence());
      await passAt(rig, 3);
      expect(await streakOf(rig)).toEqual({ head12: '9'.repeat(12), count: 1, firstUnknownAtIso: at(3) });
    });
  });

  it('still parks on a required quality check, whether or not the other checks ended', async () => {
    for (const checks of [ENDED, JUST_MERGED]) {
      const required = [...checks.filter(({ name }) => name !== SONAR), redQuality({ required: true })];
      expect((await runWith({ checks: required })).result).toMatchObject(PARKED);
    }
  });

  it('still parks on any other red check, whether or not the other checks ended', async () => {
    for (const conclusion of ['FAILURE', 'CANCELLED'] as const) {
      for (const checks of [ENDED, JUST_MERGED]) {
        const red = checks.map((entry) => (entry.name === 'sync' ? check('sync', conclusion) : entry));
        expect((await runWith({ checks: red })).result, conclusion).toMatchObject(PARKED);
        const redAlone = red.filter(({ name }) => name !== SONAR);
        expect((await runWith({ checks: redAlone })).result, conclusion).toMatchObject(PARKED);
      }
    }
  });

  it('an unreadable answer delays only a clean base merge: any other move parks at once', async () => {
    const answers = { checks: ENDED, rollup: 'refused' } as const;
    expect((await runWith(answers)).result).toEqual(UNREADABLE);
    expect((await runWith(answers, cleanEvidence({ newHeadTreeSha: 'f'.repeat(40) }))).result).toMatchObject(PARKED);
  });

  it('names the quality check only when it is all that keeps the release from carrying', async () => {
    const { result } = await runWith({ checks: ENDED, rollup: 'refused' }, cleanEvidence({ automaticMergeTreeSha: null }));
    expect(result).toEqual(PENDING);
  });

  it('waits with its own reason when the details reader throws', async () => {
    const ciFailureDetails = {
      readHeadCiFailureDetails: async () => {
        throw new Error('reader down');
      },
    };
    const rig = await carryRig({ forge: { ...forgeOf({ checks: ENDED }), ciFailureDetails } });
    expect(await rig.run()).toEqual(UNREADABLE);
  });

  describe('at the signed-off head itself, in the merge step', () => {
    type Queue = NonNullable<AdvanceLaneRunDependencies['mergeQueue']>;
    const ENQUEUE_KEY = `${RUN_ID}/r0/merge-enqueue@${HEAD12}`;
    const DROPPED = { outcome: 'acted', step: 'merge-enqueue', key: ENQUEUE_KEY, reasonCode: 'merge-dropped', detail: 'checks' };
    const IN_QUEUE = { outcome: 'waiting', reason: 'merge-train' };
    const withGate = (gate: readonly Check[]) => [...ENDED.filter(({ name }) => name !== 'gate'), ...gate];
    const withQuality = (over: Partial<Check>) => [...ENDED.filter(({ name }) => name !== SONAR), redQuality(over)];

    // A title that starts with `guard:` holds without the correction too; it keeps the correction from going too far.

    /** A run on its pull request whose only red check is the quality check, beside an in-memory merge queue. */
    async function releasedRig(first: Partial<ForgeAnswers> = {}, tier: 1 | 2 = 2) {
      const forge = (next: Partial<ForgeAnswers>) => forgeOf({ checks: ENDED, head: COMMIT, ...next });
      let current = forge(first);
      const detailReads: string[] = [];
      const reader = { down: false };
      const queue: Record<string, unknown>[] = [];
      const mergeQueue = {
        listMergeEntries: async () => queue,
        dropMergeEntry: async ({ entryId }: { readonly entryId: string }) => {
          Object.assign(queue.find((entry) => entry.entryId === entryId) ?? {}, { state: 'dropped', reason: 'operator-dropped' });
          return { outcome: 'dropped' };
        },
      } as unknown as Queue;
      const rig = await carryRig({
        tier,
        forge: {
          ...current,
          ciState: { readHeadCiState: (request) => current.ciState.readHeadCiState(request) },
          ciFailureDetails: {
            readHeadCiFailureDetails: (request) => {
              detailReads.push(request.headSha);
              if (reader.down) {
                throw new Error('reader down');
              }
              return current.ciFailureDetails.readHeadCiFailureDetails(request);
            },
          },
          autoMergeEnabled: true,
          enqueueMerge: {
            enqueue: async (command) => {
              queue.push({ ...command, state: 'queued', reason: null, supersedes: null });
              return { outcome: 'created' } as never;
            },
          },
          mergeQueue,
        },
      });
      rig.movePrHead(COMMIT, cleanEvidence());
      const change = (next: Partial<ForgeAnswers>) => {
        current = forge(next);
      };
      return { ...rig, queue, detailReads, reader, change };
    }
    /** The release posted at the run's own head; the next pass is the hand-off to the merge queue. */
    async function signedOff(first: Partial<ForgeAnswers> = {}) {
      const rig = await releasedRig(first);
      expect(await rig.run()).toMatchObject({ outcome: 'acted', key: premergeKey(), reasonCode: 'premerge-success' });
      return rig;
    }

    it('goes from the checks through the sign-off into the queue and stays there, with the setting on', async () => {
      const rig = await releasedRig();
      await conduct(rig.harness, 'watching-ci', NOW);
      expect(await rig.run()).toEqual({ outcome: 'entered', state: 'merging' });
      expect(await rig.run()).toMatchObject({ key: premergeKey(), reasonCode: 'premerge-success' });
      for (let pass = 0; pass < 3; pass += 1) {
        expect(await rig.run()).toEqual(IN_QUEUE);
      }
      expect(rig.queue).toHaveLength(1);
      expect(rig.queue[0]).toMatchObject({ headOid: COMMIT, state: 'queued' });
    });

    it('of a Tier 1 run, released without a sign-off, is dropped and sent to a fix round as before', async () => {
      for (const receipt of [{ outcome: 'not-found' } as const, ownerReceipt()]) {
        const rig = await releasedRig({}, 1);
        rig.harness.setReceiptAnswer(receipt);
        expect(await rig.run()).toMatchObject({ key: premergeKey(), reasonCode: 'premerge-success' });
        expect(await rig.run()).toMatchObject(DROPPED);
        expect(await rig.run()).toEqual({ outcome: 'entered', state: 'fixing' });
        expect(rig.queue).toHaveLength(0);
        expect(rig.detailReads).toHaveLength(0);
      }
    });

    it('is dropped when the receipt at the head is the one of a review, not of a sign-off', async () => {
      const rig = await signedOff();
      rig.harness.setReceiptAnswer(automatedReceipt());
      expect(await rig.run()).toMatchObject(DROPPED);
      expect(rig.queue).toHaveLength(0);
      expect(rig.detailReads).toHaveLength(0);
    });

    it('guard: is dropped for its checks and sent to a fix round as before, with the setting off or absent', async () => {
      for (const setting of [false, 'absent'] as const) {
        const rig = await signedOff({ setting });
        expect(await rig.run(), String(setting)).toMatchObject(DROPPED);
        expect(await rig.run(), String(setting)).toEqual({ outcome: 'entered', state: 'fixing' });
        expect(rig.queue).toHaveLength(0);
        expect(rig.detailReads).toHaveLength(0);
      }
    });

    const REFUSED: readonly (readonly [string, Partial<ForgeAnswers>])[] = [
      ['a finding on a changed line', { findingLine: CHANGED_LINE }],
      ['a required quality check', { checks: withQuality({ required: true }) }],
      ['a quality check not known to be optional', { checks: withQuality({ required: null }) }],
      ['a red check of another kind', { checks: [...ENDED, check('lint', 'FAILURE')] }],
      ['a check that still runs', { checks: [...ENDED, check('slow', null)] }],
      ['a check of the CI rule that is absent', { checks: withGate([]) }],
      ['a red check of the CI rule', { checks: withGate([check('gate', 'FAILURE', { required: true })]) }],
      ['a refused read', { rollup: 'refused' }],
      ['a failing read', { rollup: 'throw' }],
      ['an answer cut short', { rollup: 'truncated' }],
      ['an answer of another commit', { rollup: 'another-commit' }],
      ['a pull request that moved meanwhile', { movedTo: NEW_HEAD }],
    ];

    it.each(REFUSED)('guard: never enters the queue with %s', async (_name, answers) => {
      const rig = await signedOff(answers);
      expect(await rig.run()).toMatchObject(DROPPED);
      expect(rig.queue).toHaveLength(0);
    });

    it.each(REFUSED)('leaves the queue again with %s', async (_name, answers) => {
      const rig = await signedOff();
      expect(await rig.run()).toEqual(IN_QUEUE);
      expect(rig.queue).toMatchObject([{ state: 'queued' }]);
      rig.change(answers);
      expect(await rig.run()).toMatchObject(DROPPED);
      expect(rig.queue).toMatchObject([{ state: 'dropped' }]);
    });

    it('guard: never enters the queue when the CI rule is not known', async () => {
      const rig = await signedOff({ rule: 'absent' });
      expect(await rig.run()).toMatchObject(DROPPED);
      expect(rig.queue).toHaveLength(0);
    });

    it('guard: never enters the queue when the details reader itself throws', async () => {
      const rig = await signedOff();
      rig.reader.down = true;
      expect(await rig.run()).toMatchObject(DROPPED);
      expect(rig.queue).toHaveLength(0);
    });

    it('guard: is neither judged nor handed over before its own release', async () => {
      const rig = await releasedRig();
      rig.harness.setReceiptAnswer({ outcome: 'not-found' });
      for (let pass = 0; pass < 3; pass += 1) {
        await rig.run();
      }
      expect(successStatuses(rig.harness)).toHaveLength(0);
      expect(rig.detailReads).toHaveLength(0);
      expect(rig.queue).toHaveLength(0);
    });

    it('is not judged at the old head once the pull request moved on', async () => {
      const rig = await signedOff();
      expect(await rig.run()).toEqual(IN_QUEUE);
      const reads = rig.detailReads.length;
      rig.movePrHead(NEW_HEAD, { ok: false, reason: 'refused', code: 'no-mirror' });
      expect(await rig.run()).toEqual(IN_QUEUE);
      expect(rig.queue).toMatchObject([{ headOid: COMMIT, state: 'queued' }]);
      expect(rig.detailReads.slice(reads)).not.toContain(COMMIT);
    });

    it('guard: keeps a recorded drop: a later good answer does not judge the head again', async () => {
      const rig = await signedOff({ rollup: 'refused' });
      expect(await rig.run()).toMatchObject(DROPPED);
      const reads = rig.detailReads.length;
      rig.change({});
      expect(await rig.run()).toEqual({ outcome: 'entered', state: 'fixing' });
      expect(rig.detailReads).toHaveLength(reads);
    });

    it('after a conflict drop parks for the conflict, and for a fix round only with the setting off', async () => {
      for (const setting of [true, false]) {
        const rig = await signedOff({ setting });
        rig.change({ checks: ENDED.filter(({ name }) => name !== SONAR) });
        expect(await rig.run()).toEqual(IN_QUEUE);
        Object.assign(rig.queue[0]!, { state: 'dropped', reason: 'conflict' });
        rig.change({});
        expect(await rig.run()).toMatchObject({ reasonCode: 'merge-dropped', detail: 'conflict' });
        expect(await rig.run()).toMatchObject(setting ? PARKED : { outcome: 'entered', state: 'fixing' });
      }
    });
  });
});
