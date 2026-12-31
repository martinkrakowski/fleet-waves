/**
 * The premerge status reads a pre-merge review by the same rule as the step that recorded it: a failed review whose
 * findings are all out of scope is a passed one, for the review step and for the merge hold alike. It is never an
 * attestation: a Tier 2 run waits for the owner's receipt as after a plain pass. The evidence use cases and stores
 * are the real in-memory ones; no network, no subprocess.
 */

import {
  AssessHeadAcceptanceUseCase,
  EvidenceAssessment,
  EvidenceAssessmentRepositoryAdapter,
  InspectAcceptanceEvidenceUseCase,
  OpenEvidenceAssessmentUseCase,
  RecordFindingDispositionUseCase,
  assessmentIdForAttempt,
  type ReviewReceiptRecord,
} from '@fleet/evidence-and-acceptance';
import { describe, expect, it } from 'vitest';

import type { AttemptRecord } from '../../../domain/execution-records.js';
import { LaneRun } from '../../../domain/entities/LaneRun.js';
import { laneRunJournalState } from '../../../domain/lane-run-journal.js';
import { laneRunConductEntry, laneRunIntentEntry, laneRunResultEntry } from '../../../domain/lane-run-step-facts.js';
import type { PremergeMode } from '../../../domain/lane-run-transitions.js';
import { AcceptanceAssessmentAdapter } from '../../../infrastructure/adapters/AcceptanceAssessmentAdapter.adapter.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { ReviewAssessmentAdapter } from '../../../infrastructure/adapters/ReviewAssessmentAdapter.adapter.js';
import { ReviewRequestAdapter } from '../../../infrastructure/adapters/ReviewRequestAdapter.adapter.js';
import type { ExecuteAuthorizedForgeActionRequest } from '../../ports/in/ExecuteAuthorizedForgeActionPort.in-port.js';
import type { ReviewRequest } from '../../ports/out/ReviewRequestPort.out-port.js';
import { AdvanceLaneRunUseCase } from '../AdvanceLaneRunUseCase.use-case.js';
import type { AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';
import { simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const ATTEMPT_ID = 'attempt-1';
const NOW = '2026-10-27T10:00:00.000Z';
const HEAD = 'a'.repeat(40);
const POLICY = 'policy-example-1';
const BRANCH = 'fleet/run-01JB0000000000000000000000';
const PROSE = '# Task\n\nExample.\n';
const MANIFEST = JSON.stringify({ acceptanceChecks: ['check-1'], acceptanceSpec: { commands: [{ argv: ['corepack', 'yarn', 'test'] }] } });
const CHANGED_FILE = 'packages/mine/src/changed.ts';
const UNCHANGED_FILE = 'packages/other/src/unchanged.ts';
const OWNED_UNCHANGED_FILE = 'packages/mine/src/unchanged.ts';

type Found = Pick<ReviewReceiptRecord['findings'][number], 'severity' | 'filePath'>;
const OUTSIDE: Found = { severity: 'major', filePath: UNCHANGED_FILE };

interface Options {
  /** What the pre-merge review finds, with the verdict `fail`; nothing (a plain pass) when empty. */
  readonly found: readonly Found[];
  readonly premergeMode?: PremergeMode;
  /** The lane's changed files cannot be read. */
  readonly scopeUnreadable?: boolean;
  /** The store refuses the out-of-scope record. */
  readonly recordRefused?: boolean;
  /** The receipt cannot be found again after its step. */
  readonly receiptGone?: boolean;
}

const ATTEMPT = {
  id: ATTEMPT_ID, workOrderId: 'wo-example-1', kind: 'initial', fixNumber: 0, priorAttemptId: null,
  worktreePath: '/tmp/opencode/wo-example-1/wt-example-1', baseCommit: 'c'.repeat(40), state: 'collected', outcome: null,
  briefDigest: simpleDeterministicHexDigest(PROSE + '\n' + MANIFEST), briefPackagePath: '.lane/brief-package',
  sessionId: null, completionReceipt: null,
  artifacts: { headCommit: HEAD, commitsSinceBase: [HEAD], collectedArtifactPaths: [], notes: 'present' },
  runner: { kind: 'opencode', remotePort: 4166, host: 'alias', hostName: 'host', agent: null, model: null, variant: null },
  seatPlan: {
    version: 1,
    'first-pass': [{ id: 'fp-1', model: 'glm-5', tool: 'opencode' }],
    fix: [{ id: 'fx-1', model: 'kimi-3', tool: 'opencode' }],
    review: [{ id: 'rev-1', model: 'qwen-4', tool: 'opencode' }],
  },
  seatSelection: { role: 'first-pass', seatIndex: 0, seatId: 'fp-1', model: 'glm-5', tool: 'opencode', variant: null, agent: null },
  stopReason: 'none', createdAtIso: NOW, updatedAtIso: NOW,
} as unknown as AttemptRecord;

/** A Tier 2 run in `merging`, accepted at its head, its pull request open there and green, no pre-merge review yet. */
async function mergingRun(options: Options) {
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attemptRepo = new AttemptRepositoryAdapter();
  const assessments = new EvidenceAssessmentRepositoryAdapter();
  const assessmentId = assessmentIdForAttempt(ATTEMPT_ID);
  const posted: string[] = [];
  let enqueued = 0;
  let ulid = 0;
  const newUlid = () => '01JB00000000000000000000' + String(ulid++).padStart(2, '0');

  const open = new OpenEvidenceAssessmentUseCase({ repo: assessments });
  await open.openEvidenceAssessment({
    attemptId: ATTEMPT_ID, projectId: 'project-example-1', candidateHeadSha: HEAD, policyRevision: POLICY,
    implementerModel: 'glm-5', requiredChecks: ['check-1'], nowIso: NOW,
  });
  const change = async (edit: (assessment: EvidenceAssessment) => void) => {
    const aggregate = EvidenceAssessment.fromRecord((await assessments.findAssessmentById(assessmentId))!);
    edit(aggregate);
    await assessments.saveAssessment(aggregate.toRecord());
  };
  const recordReview = async (
    kind: 'brief-check' | 'code-review' | 'pre-merge', requestId: string | undefined, found: readonly Found[] = [],
  ): Promise<ReviewReceiptRecord> => {
    const id = `rcpt-${kind}-${requestId ?? 'owner'}`;
    const receipt: ReviewReceiptRecord = {
      id, assessmentId, projectId: 'project-example-1', attemptId: ATTEMPT_ID, candidateHeadSha: HEAD,
      reviewerModel: 'qwen-4', implementerModel: 'glm-5', readOnlyVerified: true, result: found.length > 0 ? 'fail' : 'pass',
      findings: found.map((finding, index) => ({
        ...finding, findingId: `${id}:f-${index + 1}`, state: 'unresolved', summary: 'x', line: null,
        dispositionReason: null, dispositionEvidenceRef: null,
      })),
      evidenceRef: 'ref', policyRevision: POLICY, completedAtIso: NOW, kind, ...(requestId === undefined ? {} : { requestId }),
    };
    await change((aggregate) => aggregate.appendReviewReceipt(receipt, NOW));
    return receipt;
  };
  await change((aggregate) => aggregate.appendVerificationReceipt({
    id: 'check-1-receipt', assessmentId, projectId: 'project-example-1', attemptId: ATTEMPT_ID, candidateHeadSha: HEAD,
    hostId: 'host', procedureName: 'check-1', result: 'pass', exitCode: 0, evidenceRef: 'ref', policyRevision: POLICY, completedAtIso: NOW,
  }, NOW));
  await recordReview('brief-check', 'review-01JB0000000000000000000A01');
  await recordReview('code-review', 'review-01JB0000000000000000000A02');

  const created = LaneRun.create({
    version: 1, runId: RUN_ID, workOrderId: 'wo-example-1', tier: 2, seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null }, round: 0, attemptIds: [ATTEMPT_ID], prNumber: 7,
    parked: null, parkCount: 0, lease: null, revision: 1, runPolicyRevision: POLICY, branchName: BRANCH,
  });
  if (!created.success) throw new Error('fixture run');
  await runRepo.create(created.value.toRecord());
  await runRepo.acquireLease(RUN_ID, { holderId: 'driver', observedFence: 0, leaseUntilIso: '2026-10-27T10:05:00.000Z', nowIso: NOW });
  await attemptRepo.saveAttempt(ATTEMPT);

  const assess = new AssessHeadAcceptanceUseCase({
    repo: assessments,
    forgeMode: 'none',
    attemptOwnerDecisionPort: { readAttemptOwnerDecisionReferences: async () => ({ outcome: 'recorded', ownerDecisionReferences: [] }) },
  });
  const inspector = new InspectAcceptanceEvidenceUseCase({ repo: assessments });
  const dispositions = new RecordFindingDispositionUseCase({ repo: assessments });
  const receipts = new ReviewRequestAdapter({
    recordFindingDisposition: (request) => dispositions.recordFindingDisposition(request),
    inspectAcceptanceEvidence: (request) => inspector.inspectAcceptanceEvidence(request),
  });

  const deps = {
    runRepo,
    runJournal,
    attemptRepo,
    executionJournal: new ExecutionJournalAdapter(),
    newUlid,
    artifactPort: {
      readChangedPaths: async () => (options.scopeUnreadable === true ? null : [CHANGED_FILE]),
      readFileLineCount: async () => 100,
      readTrackedPaths: async () => [CHANGED_FILE, UNCHANGED_FILE, OWNED_UNCHANGED_FILE],
      readBriefManifest: async () => MANIFEST,
      readBriefFile: async () => PROSE,
      verifyArtifactManifest: async () => ({ outcome: 'sealed' }),
    },
    sameModelFamily: (left: string, right: string) => left === right,
    workOrderRepo: {
      findWorkOrderById: async () => ({ id: 'wo-example-1', projectId: 'project-example-1', ownedPaths: ['packages/mine/src'] }),
    },
    reviewAssessment: new ReviewAssessmentAdapter({ openEvidenceAssessment: (request) => open.openEvidenceAssessment(request) }),
    acceptanceAssessment: new AcceptanceAssessmentAdapter({
      assessReceipts: async (request) => {
        const result = await assess.assessHeadReceipts({
          assessmentId, candidateHeadSha: request.candidateHeadSha, policyRevision: request.policyRevision,
        });
        return result.outcome === 'receipts-passed'
          ? { outcome: 'passed', receiptsId: result.receiptsId, assessedHeadSha: result.candidateHeadSha }
          : { outcome: 'rejected', reason: 'blocked' };
      },
    }),
    conductorForgeGrant: { issueConductorForgeGrant: async () => ({ outcome: 'issued', grantId: 'grant-1', decisionRevision: 'policy:conductor@1' }) },
    executeForgeAction: {
      executeAuthorizedForgeAction: async (request: ExecuteAuthorizedForgeActionRequest) => {
        posted.push(request.status!.state);
        return { outcome: 'executed', headSha: request.expectedHeadSha };
      },
    },
    forgeRead: {
      readPullRequest: async () => ({
        outcome: 'found',
        pullRequest: {
          number: 7, state: 'open', mergeState: 'clean', headSha: HEAD, headRef: BRANCH, isCrossRepository: false,
          headRepositoryOwner: 'owner-example', baseRef: 'main', mergedAtIso: null, closedAtIso: null, mergeCommitSha: null,
        },
      }),
      isConfigured: () => true,
      listOpenPullRequestsByBase: async () => ({ outcome: 'unavailable', reason: 'not-used' }),
    },
    ciState: { readHeadCiState: async (request: { headSha: string }) => ({ headSha: request.headSha, state: 'passed', reason: 'read' }) },
    enqueueMerge: { enqueue: async () => { enqueued += 1; return { outcome: 'refused', reason: 'invalid-head' }; } },
    mergeQueue: { listMergeEntries: async () => [] },
    forgeRepository: { owner: 'owner-example', repo: 'repo-example' },
    premergeMode: options.premergeMode ?? 'auto-attest',
    reviewRequest: {
      requestReview: async (request: ReviewRequest) => {
        const stored = await recordReview(request.kind as 'pre-merge', request.requestId, options.found);
        return {
          outcome: 'receipt',
          receipt: {
            receiptId: stored.id, requestId: request.requestId, kind: request.kind, reviewerModel: stored.reviewerModel,
            candidateHeadSha: HEAD, verdict: stored.result === 'pass' ? 'passed' : 'failed', findings: stored.findings,
          },
        };
      },
      findReviewReceipt: (request: Parameters<typeof receipts.findReviewReceipt>[0]) => receipts.findReviewReceipt(request),
      findLatestReceiptOfKind: async (request: Parameters<typeof receipts.findLatestReceiptOfKind>[0]) =>
        options.receiptGone === true ? { outcome: 'not-found' } : receipts.findLatestReceiptOfKind(request),
      recordOutOfScope: async (request: Parameters<typeof receipts.recordOutOfScope>[0]) =>
        options.recordRefused === true ? { outcome: 'refused' } : receipts.recordOutOfScope(request),
    },
  } as unknown as AdvanceLaneRunDependencies;

  const acceptKey = `${RUN_ID}/r0/accept/0@${HEAD.slice(0, 12)}`;
  for (const entry of [
    laneRunConductEntry(newUlid(), RUN_ID, 'merging', NOW),
    laneRunIntentEntry(newUlid(), RUN_ID, acceptKey, null, NOW),
    laneRunResultEntry(newUlid(), RUN_ID, acceptKey, 'completed', 'accepted', NOW),
  ]) {
    expect((await runJournal.append(entry)).outcome).toBe('appended');
  }

  const advance = () =>
    new AdvanceLaneRunUseCase(deps).advanceLaneRun({ runId: RUN_ID, lease: { holderId: 'driver', fence: 1 }, halted: false, nowIso: NOW });
  const state = async () => laneRunJournalState(await runJournal.listForRun(RUN_ID), RUN_ID);
  return { advance, state, posted, enqueued: () => enqueued, attest: () => recordReview('pre-merge', undefined) };
}

const WAITING = { outcome: 'waiting', reason: 'premerge-pending' };

describe('the premerge status after a failed pre-merge review whose findings are all out of scope', () => {
  // The first row is the reference: what follows a plain pass must follow the others too.
  it.each<[string, readonly Found[], string | undefined]>([
    ['a plain pass', [], undefined],
    ['one major out of scope', [OUTSIDE], 'out-of-scope-findings'],
    ['a major out of scope and a minor in scope', [OUTSIDE, { severity: 'minor', filePath: CHANGED_FILE }], 'minor-only-findings'],
  ])('waits for the attestation, then posts success and stays in merging: %s', async (_name, found, detail) => {
    const run = await mergingRun({ found });
    const review = await run.advance();
    expect(review).toMatchObject({ outcome: 'acted', step: 'pre-merge', reasonCode: 'review-passed' });
    expect(review.outcome === 'acted' ? review.detail : null).toBe(detail);

    for (let i = 0; i < 3; i += 1) expect(await run.advance()).toEqual(WAITING);
    expect(run.posted).toEqual(['pending']);
    expect(run.enqueued()).toBe(0);
    expect(await run.state()).toBe('merging');

    await run.attest();
    expect(await run.advance()).toMatchObject({ outcome: 'acted', step: 'premerge', reasonCode: 'premerge-success' });
    expect(run.posted).toEqual(['pending', 'success']);
    expect(await run.state()).toBe('merging');
  });

  it('keeps waiting under the human gate, whoever recorded a receipt', async () => {
    const run = await mergingRun({ found: [OUTSIDE], premergeMode: 'human-gate' });
    await run.advance();
    expect(await run.advance()).toEqual(WAITING);
    await run.attest();
    expect(await run.advance()).toEqual(WAITING);
    expect(run.posted).toEqual(['pending']);
    expect(run.enqueued()).toBe(0);
  });

  it.each<[string, Omit<Options, 'found'>, readonly Found[], string]>([
    ['one finding is in scope', {}, [OUTSIDE, { severity: 'major', filePath: CHANGED_FILE }], 'review-failed'],
    ['a finding is on an owned file the lane did not change', {}, [OUTSIDE, { severity: 'major', filePath: OWNED_UNCHANGED_FILE }], 'review-failed'],
    ['a finding names no file', {}, [{ severity: 'major', filePath: null }], 'review-failed'],
    ['the lane\'s changed files cannot be read', { scopeUnreadable: true }, [OUTSIDE], 'review-failed'],
    ['the store refuses the scope record', { recordRefused: true }, [OUTSIDE], 'review-failed'],
    // Kept as it was: the review step passes an out-of-scope blocker, the merge hold does not.
    ['the finding is a blocker', {}, [{ severity: 'blocker', filePath: UNCHANGED_FILE }], 'review-passed'],
  ])('posts failure and starts a fix round when %s', async (_name, options, found, reviewed) => {
    const run = await mergingRun({ ...options, found });
    expect(await run.advance()).toMatchObject({ step: 'pre-merge', reasonCode: reviewed });
    expect(await run.advance()).toMatchObject({ step: 'premerge', reasonCode: 'premerge-failure' });
    expect(run.posted).toEqual(['failure']);
    expect(await run.advance()).toEqual({ outcome: 'entered', state: 'fixing' });
  });

  it('never posts success when the receipt is gone', async () => {
    const run = await mergingRun({ found: [OUTSIDE], receiptGone: true });
    // The review itself passes by its scope: only the owner's receipt is missing.
    expect(await run.advance()).toMatchObject({
      outcome: 'acted', step: 'pre-merge', reasonCode: 'review-passed', detail: 'out-of-scope-findings',
    });
    // The owner's own passing receipt is stored; the store cannot give it back.
    await run.attest();
    for (let i = 0; i < 3; i += 1) expect(await run.advance()).toEqual(WAITING);
    expect(run.posted).toEqual(['pending']);
    expect(run.enqueued()).toBe(0);
    expect(await run.state()).toBe('merging');
  });
});
