/**
 * A fix round that changes nothing keeps the head, so the run's reviews of it read as done, but they are filed
 * under the earlier attempt's assessment. The new attempt's acceptance must ask for its own review, never count
 * the earlier one. The evidence use cases and stores are the real in-memory ones; no network, no subprocess.
 * The same setup shows that a review the step passed by its scope is read as passed at acceptance too.
 */

import {
  AssessHeadAcceptanceUseCase,
  EvidenceAssessment,
  EvidenceAssessmentRepositoryAdapter,
  InspectAcceptanceEvidenceUseCase,
  OpenEvidenceAssessmentUseCase,
  RecordFindingDispositionUseCase,
  RecordReviewSupersessionUseCase,
  assessmentIdForAttempt,
  type ReviewReceiptRecord,
} from '@fleet/evidence-and-acceptance';
import { describe, expect, it } from 'vitest';

import type { AttemptRecord } from '../../../domain/execution-records.js';
import { LaneRun } from '../../../domain/entities/LaneRun.js';
import { buildLaneRunStepKey } from '../../../domain/lane-run-keys.js';
import { laneRunConductEntry, laneRunIntentEntry, laneRunResultEntry } from '../../../domain/lane-run-step-facts.js';
import type { LaneRunStateValue } from '../../../domain/value-objects/LaneRunState.vo.js';
import { AcceptanceAssessmentAdapter } from '../../../infrastructure/adapters/AcceptanceAssessmentAdapter.adapter.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { ReviewRequestAdapter } from '../../../infrastructure/adapters/ReviewRequestAdapter.adapter.js';
import { ReviewAssessmentAdapter } from '../../../infrastructure/adapters/ReviewAssessmentAdapter.adapter.js';
import { AdvanceLaneRunUseCase } from '../AdvanceLaneRunUseCase.use-case.js';
import type { AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';
import { simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';
import type { ReviewRequest } from '../../ports/out/ReviewRequestPort.out-port.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-10-27T10:00:00.000Z';
const HEAD = 'a'.repeat(40);
const OTHER_HEAD = 'b'.repeat(40);
const POLICY = 'policy-example-1';
const BRIEF_REQUEST = 'review-01JB0000000000000000000A01';
const CODE_REQUEST = 'review-01JB0000000000000000000A02';
const CHECKS = ['check-1', 'check-2'];
const PROSE = '# Task\n\nExample.\n';
const MANIFEST = JSON.stringify({
  acceptanceChecks: CHECKS,
  acceptanceSpec: { commands: [{ argv: ['corepack', 'yarn', 'build'] }, { argv: ['corepack', 'yarn', 'test'] }] },
});

const SEATS = {
  version: 1 as const,
  'first-pass': [{ id: 'fp-1', model: 'glm-5', tool: 'opencode' }],
  fix: [{ id: 'fx-1', model: 'kimi-3', tool: 'opencode' }],
  review: [{ id: 'rev-1', model: 'qwen-4', tool: 'opencode' }],
};

interface Options {
  /** The fix attempt's head; the first attempt's by default. */
  readonly fixHead?: string;
  readonly fixModel?: string;
  readonly reviewSeats?: readonly string[];
  /** The policy revision of the first attempt's assessment; the run's by default. */
  readonly firstPolicy?: string;
  /** The first attempt's code review raised an unresolved blocker, journalled as failed. */
  readonly blocker?: boolean;
  /**
   * Two receipts on the first attempt's assessment that no journal entry names, as `evidence record-review` writes
   * them: the first one with this result, a later one passing.
   */
  readonly outsideReceipt?: 'pass' | 'fail';
  /** How the first attempt's assessment reads back for its receipts; `read` by default. */
  readonly receiptRead?: 'read' | 'throws' | 'missing';
  /** A passed review of the first attempt whose receipt is not on its assessment, which still reads. */
  readonly lostReceipt?: 'brief-check' | 'code-review';
  /**
   * An attempt before the first one, never collected and without an assessment. `idle`: the journal shows that the
   * next attempt was prepared right after it. `gated`: a gate entry lies in between. `unprepared`: as `idle`,
   * without the attempt's own prepare entry.
   */
  readonly extraAttempt?: 'idle' | 'gated' | 'unprepared';
  /** Every review requested from the conductor raises a blocker. */
  readonly newBlocker?: boolean;
  /** What every brief check requested from the conductor finds, with the verdict `fail`. */
  readonly briefFindings?: readonly NewFinding[];
  /** The diff is large and touches domain code: a code review without findings needs a second one. */
  readonly largeDiff?: boolean;
  /** The second attempt has no receipt for its last check. */
  readonly missingCheck?: boolean;
  /** The latest brief check is not found by its kind, only by its request id. */
  readonly briefByRequestOnly?: boolean;
  /** What the code review of each head finds, with the verdict `fail`. The first attempt's is then a real step too. */
  readonly codeFindings?: Readonly<Record<string, readonly NewFinding[]>>;
  /** What git answers for the change from the first head to the fixed one; the lane's changed file by default. */
  readonly fixFiles?: readonly string[] | null;
  /** The answer to a code review of the second attempt is lost after its receipt was stored. */
  readonly answerLost?: boolean;
  /** The lane's changed files at the first head cannot be read again once the second attempt is reviewed. */
  readonly earlierScopeGone?: boolean;
  /** What successive code reviews of the first head find, one entry per review; replaces its `codeFindings`. */
  readonly firstReviews?: readonly (readonly NewFinding[])[];
}

type NewFinding = Pick<ReviewReceiptRecord['findings'][number], 'severity' | 'filePath'> & { readonly line?: number };

/** Every tracked file has this many lines; a finding past them cites nothing. */
const FILE_LINES = 100;

const CHANGED_FILE = 'packages/mine/src/domain/changed.ts';
const BLOCKER: NewFinding = { severity: 'blocker', filePath: null };
const UNCHANGED_FILE = 'packages/other/src/unchanged.ts';
/** Changed by the fix, but equal to the lane's base again. */
const RESTORED_FILE = 'packages/mine/src/domain/restored.ts';

function attempt(id: string, options: { fix?: boolean; head?: string; model: string }): AttemptRecord {
  const head = options.head ?? HEAD;
  return {
    id,
    workOrderId: 'wo-example-1',
    kind: options.fix === true ? 'fix' : 'initial',
    fixNumber: options.fix === true ? 1 : 0,
    priorAttemptId: options.fix === true ? 'attempt-1' : null,
    worktreePath: '/tmp/opencode/wo-example-1/wt-example-1',
    baseCommit: 'c'.repeat(40),
    state: 'collected',
    outcome: null,
    briefDigest: simpleDeterministicHexDigest(PROSE + '\n' + MANIFEST),
    briefPackagePath: '.lane/brief-package',
    sessionId: null,
    completionReceipt: null,
    artifacts: { headCommit: head, commitsSinceBase: [head], collectedArtifactPaths: [], notes: 'present' },
    runner: { kind: 'opencode', remotePort: 4166, host: 'alias', hostName: 'host', agent: null, model: null, variant: null },
    seatPlan: SEATS,
    seatSelection: {
      role: options.fix === true ? 'fix' : 'first-pass',
      seatIndex: 0,
      seatId: options.fix === true ? 'fx-1' : 'fp-1',
      model: options.model,
      tool: 'opencode',
      variant: null,
      agent: null,
    },
    stopReason: 'none',
    createdAtIso: NOW,
    updatedAtIso: NOW,
  };
}

function stepKey(round: number, step: 'gate' | 'brief-check' | 'code-review', head = HEAD): string {
  const built = buildLaneRunStepKey({
    runId: RUN_ID, round, step, seatIndex: 0, attemptOrdinal: null, head12: head.slice(0, 12), retry: null,
  });
  if (!built.ok) throw new Error('fixture key');
  return built.key;
}

async function scenario(options: Options = {}) {
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attemptRepo = new AttemptRepositoryAdapter();
  const executionJournal = new ExecutionJournalAdapter();
  const assessments = new EvidenceAssessmentRepositoryAdapter();
  const open = new OpenEvidenceAssessmentUseCase({ repo: assessments });
  const assess = new AssessHeadAcceptanceUseCase({
    repo: assessments,
    forgeMode: 'none',
    attemptOwnerDecisionPort: {
      readAttemptOwnerDecisionReferences: async () => ({ outcome: 'recorded', ownerDecisionReferences: [] }),
    },
    ...(options.largeDiff === true
      ? { attemptDiffFacts: { readAttemptDiffFacts: async () => ({ outcome: 'read' as const, changedLines: 900, files: [CHANGED_FILE] }) } }
      : {}),
  });
  const reviews: ReviewRequest[] = [];
  let ulid = 0;
  const newUlid = () => '01JB00000000000000000000' + String(ulid++).padStart(2, '0');
  const head = options.fixHead ?? HEAD;
  const seats = { ...SEATS, review: (options.reviewSeats ?? ['qwen-4']).map((model, i) => ({ id: `rev-${i + 1}`, model, tool: 'opencode' })) };
  const first = { ...attempt('attempt-1', { model: 'glm-5' }), seatPlan: seats };
  const fix = { ...attempt('attempt-2', { fix: true, head, model: options.fixModel ?? 'kimi-3' }), seatPlan: seats };

  async function openFor(record: AttemptRecord, model: string, policyRevision: string): Promise<void> {
    const recordHead = record.artifacts!.headCommit;
    await open.openEvidenceAssessment({
      attemptId: record.id, projectId: 'project-example-1', candidateHeadSha: recordHead, policyRevision,
      implementerModel: model, requiredChecks: CHECKS, nowIso: NOW,
    });
    const id = assessmentIdForAttempt(record.id);
    const aggregate = EvidenceAssessment.fromRecord((await assessments.findAssessmentById(id))!);
    if (aggregate.toRecord().verificationReceipts.length === 0) {
      for (const check of options.missingCheck === true && record.id === 'attempt-2' ? CHECKS.slice(0, 1) : CHECKS) {
        aggregate.appendVerificationReceipt({
          id: `${id}-${check}`, assessmentId: id, projectId: 'project-example-1', attemptId: record.id,
          candidateHeadSha: recordHead, hostId: 'host', procedureName: check, result: 'pass', exitCode: 0,
          evidenceRef: 'ref', policyRevision, completedAtIso: NOW,
        }, NOW);
      }
      await assessments.saveAssessment(aggregate.toRecord());
    }
  }

  async function recordReview(
    attemptId: string, requestId: string, kind: 'brief-check' | 'code-review', reviewerModel: string,
    found: readonly NewFinding[] = [], verdict: ReviewReceiptRecord['result'] = found.length > 0 ? 'fail' : 'pass',
  ): Promise<ReviewReceiptRecord> {
    const id = assessmentIdForAttempt(attemptId);
    const aggregate = EvidenceAssessment.fromRecord((await assessments.findAssessmentById(id))!);
    const record = aggregate.toRecord();
    const receipt: ReviewReceiptRecord = {
      id: `rcpt-${requestId}`, assessmentId: id, projectId: record.projectId, attemptId,
      candidateHeadSha: record.candidateHeadSha, reviewerModel, implementerModel: record.implementerModel,
      readOnlyVerified: true, result: verdict,
      findings: found.map((finding, index) => ({
        ...finding, findingId: `rcpt-${requestId}:f-${index + 1}`, state: 'unresolved', summary: 'x', line: finding.line ?? null,
        dispositionReason: null, dispositionEvidenceRef: null,
      })),
      evidenceRef: 'ref', policyRevision: record.policyRevision, completedAtIso: NOW, kind, requestId,
    };
    aggregate.appendReviewReceipt(receipt, NOW);
    await assessments.saveAssessment(aggregate.toRecord());
    return receipt;
  }

  const created = LaneRun.create({
    version: 1, runId: RUN_ID, workOrderId: 'wo-example-1', tier: 2, seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null }, round: 0,
    attemptIds: options.extraAttempt === undefined ? ['attempt-1'] : ['attempt-0', 'attempt-1'], prNumber: null,
    parked: null, parkCount: 0, lease: null, revision: 1, runPolicyRevision: POLICY,
  });
  if (!created.success) throw new Error('fixture run');
  await runRepo.create(created.value.toRecord());
  await runRepo.acquireLease(RUN_ID, { holderId: 'driver', observedFence: 0, leaseUntilIso: '2026-10-27T10:05:00.000Z', nowIso: NOW });
  await attemptRepo.saveAttempt(first);

  const acceptanceAssessment = new AcceptanceAssessmentAdapter({
    assessReceipts: async (request) => {
      const result = await assess.assessHeadReceipts({
        assessmentId: assessmentIdForAttempt(request.attemptId),
        candidateHeadSha: request.candidateHeadSha,
        policyRevision: request.policyRevision,
      });
      if (result.outcome === 'receipts-passed') {
        return { outcome: 'passed', receiptsId: result.receiptsId, assessedHeadSha: result.candidateHeadSha };
      }
      if (result.outcome !== 'blocked') return { outcome: 'rejected', reason: result.reason };
      return {
        outcome: 'rejected', reason: 'blocked', blockerDetails: result.blockerDetails,
        ...(result.blockerCode === undefined ? {} : { blockerCode: result.blockerCode }),
      };
    },
  });

  const answerOf = (receipt: ReviewReceiptRecord) => ({
    receiptId: receipt.id, requestId: receipt.requestId, kind: receipt.kind, reviewerModel: receipt.reviewerModel,
    candidateHeadSha: receipt.candidateHeadSha, verdict: receipt.result === 'pass' ? 'passed' : 'failed', findings: receipt.findings,
  });

  const inspector = new InspectAcceptanceEvidenceUseCase({ repo: assessments });
  const dispositions = new RecordFindingDispositionUseCase({ repo: assessments });
  const supersessions = new RecordReviewSupersessionUseCase({ repo: assessments });
  const receipts = new ReviewRequestAdapter({
    recordReviewSupersession: (request) => supersessions.recordReviewSupersession(request),
    recordFindingDisposition: (request) => dispositions.recordFindingDisposition(request),
    inspectAcceptanceEvidence: async (request) => {
      if (options.receiptRead === 'throws') throw new Error('unreadable');
      if (options.receiptRead === 'missing' && request.assessmentId === assessmentIdForAttempt('attempt-1')) {
        return { outcome: 'not-found', query: request.assessmentId };
      }
      return inspector.inspectAcceptanceEvidence(request);
    },
  });

  let slowRuns = 0;
  let firstAsked = 0;
  let fixing = false;
  const deps = {
    runRepo,
    runJournal,
    attemptRepo,
    executionJournal,
    newUlid,
    gatePhases: true,
    // The first slow run fails by chance; every later one passes.
    evaluateAttemptGate: {
      evaluateAttemptGate: async () =>
        slowRuns++ === 0
          ? { verdict: 'failed', reason: 'slow failed', results: [], commandIndexes: [1] }
          : { verdict: 'passed', results: [], commandIndexes: [] },
    },
    artifactPort: {
      readChangedPaths: async (_worktree: string, base: string, at: string) => {
        if (options.earlierScopeGone === true && at === HEAD && reviews.some((asked) => asked.attemptId === 'attempt-2')) return null;
        if (base === HEAD && options.fixFiles !== undefined) return options.fixFiles;
        // Unreadable right after the first slow failure, so that one goes to the fix round and is not retried at once.
        return slowRuns === 1 && !fixing ? null : [CHANGED_FILE];
      },
      readFileLineCount: async () => FILE_LINES,
      readTrackedPaths: async () => [CHANGED_FILE, UNCHANGED_FILE, RESTORED_FILE],
      readBriefManifest: async () => MANIFEST,
      readBriefFile: async () => PROSE,
      verifyArtifactManifest: async () => ({ outcome: 'sealed' }),
    },
    sameModelFamily: (left: string, right: string) => left === right,
    workOrderRepo: {
      findWorkOrderById: async () => ({ id: 'wo-example-1', projectId: 'project-example-1', ownedPaths: ['packages/mine/src'] }),
    },
    reviewAssessment: new ReviewAssessmentAdapter({ openEvidenceAssessment: (request) => open.openEvidenceAssessment(request) }),
    acceptanceAssessment,
    reviewRequest: {
      requestReview: async (request: ReviewRequest) => {
        reviews.push(request);
        const found = request.kind === 'brief-check' ? options.briefFindings
          : (request.attemptId === 'attempt-1' ? options.firstReviews?.[firstAsked++] : undefined) ??
            options.codeFindings?.[request.candidateHeadSha];
        const stored = await recordReview(
          request.attemptId, request.requestId, request.kind as 'code-review', request.reviewerModel,
          options.newBlocker === true ? [BLOCKER] : found,
        );
        if (options.answerLost === true && request.kind === 'code-review' && request.attemptId === 'attempt-2') {
          throw new Error('answer lost');
        }
        return { outcome: 'receipt', receipt: answerOf(stored) };
      },
      findReviewReceipt: (request: Parameters<typeof receipts.findReviewReceipt>[0]) => receipts.findReviewReceipt(request),
      readReviewStandingAt: (request: { attemptId: string; candidateHeadSha: string }) => receipts.readReviewStandingAt(request),
      findLatestReceiptOfKind: async (request: Parameters<typeof receipts.findLatestReceiptOfKind>[0]) =>
        options.briefByRequestOnly === true && request.kind === 'brief-check'
          ? { outcome: 'not-found' }
          : receipts.findLatestReceiptOfKind(request),
      recordSupersession: (request: Parameters<typeof receipts.recordSupersession>[0]) => receipts.recordSupersession(request),
      recordOutOfScope: (request: Parameters<typeof receipts.recordOutOfScope>[0]) => receipts.recordOutOfScope(request),
    },
  } as unknown as AdvanceLaneRunDependencies;

  const append = async (entry: Parameters<typeof runJournal.append>[0]) => {
    expect((await runJournal.append(entry)).outcome).toBe('appended');
  };
  const conduct = (state: LaneRunStateValue) => append(laneRunConductEntry(newUlid(), RUN_ID, state, NOW));
  const step = async (key: string, reasonCode: Parameters<typeof laneRunResultEntry>[4], detail: string | null = null, requestId: string | null = null) => {
    await append(laneRunIntentEntry(newUlid(), RUN_ID, key, requestId, NOW));
    await append(laneRunResultEntry(newUlid(), RUN_ID, key, 'completed', reasonCode, NOW, detail));
  };
  const advance = () =>
    new AdvanceLaneRunUseCase(deps).advanceLaneRun({ runId: RUN_ID, lease: { holderId: 'driver', fence: 1 }, halted: false, nowIso: NOW });

  if (options.extraAttempt !== undefined) {
    await attemptRepo.saveAttempt({ ...attempt('attempt-0', { model: 'glm-5' }), seatPlan: seats, state: 'ended', artifacts: null });
    const prepared = async (ordinal: number, attemptId: string) => {
      const built = buildLaneRunStepKey({
        runId: RUN_ID, round: 0, step: 'prepare', seatIndex: 0, attemptOrdinal: ordinal, head12: null, retry: null,
      });
      if (!built.ok) throw new Error('fixture key');
      await append(laneRunIntentEntry(newUlid(), RUN_ID, built.key, attemptId, NOW));
      await append(laneRunResultEntry(newUlid(), RUN_ID, built.key, 'completed', 'prepared', NOW));
    };
    if (options.extraAttempt !== 'unprepared') await prepared(1, 'attempt-0');
    if (options.extraAttempt === 'gated') await step(stepKey(0, 'gate', OTHER_HEAD), 'gate-failed');
    await prepared(2, 'attempt-1');
  }

  // Round 0: gate, brief-check and code-review pass on the first attempt.
  const firstPolicy = options.firstPolicy ?? POLICY;
  await openFor(first, 'glm-5', firstPolicy);
  await step(stepKey(0, 'gate'), 'gate-passed', 'phased');
  await step(stepKey(0, 'brief-check'), 'review-passed', null, BRIEF_REQUEST);
  // With a blocker, a later key of the same step passed afterwards: the failure still stands in the journal.
  if (options.blocker === true) {
    await step(stepKey(0, 'code-review'), 'review-failed', null, CODE_REQUEST);
    await step(stepKey(0, 'code-review') + '/retry1', 'review-passed');
  } else if (options.codeFindings === undefined) {
    await step(stepKey(0, 'code-review'), 'review-passed', null, CODE_REQUEST);
  }
  if (options.lostReceipt !== 'brief-check') await recordReview('attempt-1', BRIEF_REQUEST, 'brief-check', 'qwen-4');
  if (options.lostReceipt !== 'code-review' && options.codeFindings === undefined) {
    await recordReview('attempt-1', CODE_REQUEST, 'code-review', 'qwen-4', options.blocker === true ? [BLOCKER] : []);
  }
  if (options.outsideReceipt !== undefined) {
    await recordReview('attempt-1', 'review-outside', 'code-review', 'mistral-9', options.outsideReceipt === 'fail' ? [BLOCKER] : []);
    await recordReview('attempt-1', 'review-later', 'code-review', 'qwen-4');
  }
  await conduct(options.codeFindings === undefined ? 'accepting' : 'code-review');

  // The failing slow test is in the lane's package but in no owned path.
  await executionJournal.appendJournalEntry({
    id: `attempt-1:accept:${HEAD}/g10:1`, attemptId: 'attempt-1', workOrderId: 'wo-example-1', action: 'accept',
    baseCommit: 'c'.repeat(40), recordedAtIso: NOW, sessionId: null, status: 'refused',
    detail: JSON.stringify({
      predicate: 'command 2: yarn test', kind: 'command', verdict: 'fail', exitCode: 1, durationMs: 1,
      detail: 'x', failingFiles: ['packages/mine/test/chance.test.ts'],
    }),
  });

  /** The fix round changed nothing (or moved to `fixHead`): the second attempt is collected and gated. */
  async function fixRound(): Promise<void> {
    fixing = true;
    await attemptRepo.saveAttempt(fix);
    const current = (await runRepo.get(RUN_ID))!;
    const saved = await runRepo.save(
      { ...current, round: 1, attemptIds: [...current.attemptIds, 'attempt-2'], parked: null, revision: current.revision + 1 },
      { holderId: 'driver', fence: 1, nowIso: NOW },
    );
    expect(saved.outcome).toBe('saved');
    await openFor(fix, options.fixModel ?? 'kimi-3', POLICY);
    await step(stepKey(1, 'gate', head), 'gate-passed', 'phased');
    await conduct('brief-check');
  }

  /** Advances until the run parks or leaves acceptance for its pull request. */
  async function toEnd(): Promise<unknown> {
    for (let i = 0; i < 12; i += 1) {
      const result = await advance();
      if (result.outcome === 'parked' || (result.outcome === 'entered' && result.state === 'opening-pr')) return result;
      if (result.outcome !== 'acted' && result.outcome !== 'entered') return result;
    }
    throw new Error('the run did not settle');
  }

  return {
    advance, toEnd, fixRound, reviews, receipts, runJournal, runRepo, assessments, conduct, recordReview, step,
    accepts: async () =>
      (await runJournal.listForRun(RUN_ID))
        .filter((entry) => entry.kind === 'result' && entry.key?.includes('/accept/') === true)
        .map((entry) => entry.detail ?? entry.reasonCode),
    reviewResults: async () =>
      (await runJournal.listForRun(RUN_ID))
        .filter((entry) => entry.kind === 'result' && /\/r1\/(brief-check|code-review)\//.test(entry.key ?? ''))
        .map((entry) => [entry.reasonCode, entry.detail]),
  };
}

const OPENED = { outcome: 'entered', state: 'opening-pr' };
const REFUSED = { outcome: 'parked', reason: 'acceptance-rejected' };

async function firstSlowFailure(run: Awaited<ReturnType<typeof scenario>>): Promise<void> {
  const first = await run.advance();
  expect(first).toMatchObject({ step: 'accept', reasonCode: 'acceptance-rejected', detail: 'slow-gate' });
  expect(await run.advance()).toEqual({ outcome: 'entered', state: 'fixing' });
}

describe('a fix round that changed nothing (unchanged head)', () => {
  it('asks for the new attempt\'s own code review and accepts on it', async () => {
    const run = await scenario();
    await firstSlowFailure(run);
    await run.fixRound();
    expect(await run.toEnd()).toEqual(OPENED);
    expect(run.reviews).toMatchObject([{ attemptId: 'attempt-2', kind: 'code-review', implementerModel: 'kimi-3', candidateHeadSha: HEAD }]);
    expect(await run.accepts()).toEqual(['slow-gate', 'review-missing', 'passed-on-second-run']);
  });

  it('never counts a review whose reviewer implemented the new attempt: another seat is asked', async () => {
    const run = await scenario({ fixModel: 'qwen-4', reviewSeats: ['qwen-4', 'mistral-9'] });
    await firstSlowFailure(run);
    await run.fixRound();
    expect(await run.toEnd()).toEqual(OPENED);
    expect(run.reviews).toMatchObject([{ reviewerModel: 'mistral-9', implementerModel: 'qwen-4' }]);
  });

  it('parks when the only reviewer implemented the new attempt', async () => {
    const run = await scenario({ fixModel: 'qwen-4' });
    await firstSlowFailure(run);
    await run.fixRound();
    expect(await run.toEnd()).toMatchObject({ outcome: 'parked', reason: 'review-seat-unavailable' });
    expect(run.reviews).toEqual([]);
  });

  it('never counts a review made under another policy revision: a new one is asked for under the run\'s', async () => {
    const run = await scenario({ firstPolicy: 'policy-example-0' });
    await firstSlowFailure(run);
    await run.fixRound();
    expect(await run.toEnd()).toEqual(OPENED);
    expect(run.reviews).toMatchObject([{ attemptId: 'attempt-2', policyRevision: POLICY }]);
    const record = await run.assessments.findAssessmentById(assessmentIdForAttempt('attempt-2'));
    expect(record?.reviewReceipts.map((receipt) => receipt.policyRevision)).toEqual([POLICY]);
  });

  it('asks for both reviews as usual when the fix round moved the head', async () => {
    const run = await scenario({ fixHead: OTHER_HEAD });
    await firstSlowFailure(run);
    await run.fixRound();
    expect(await run.toEnd()).toEqual(OPENED);
    expect(run.reviews.map((request) => [request.kind, request.candidateHeadSha])).toEqual([
      ['brief-check', OTHER_HEAD], ['code-review', OTHER_HEAD],
    ]);
  });

  it('owes no review, and accepts nothing, when the head has a failed review with an unresolved blocker', async () => {
    const run = await scenario({ blocker: true });
    await firstSlowFailure(run);
    await run.fixRound();
    expect(await run.toEnd()).toMatchObject(REFUSED);
    expect(run.reviews).toEqual([]);
    expect(await run.accepts()).toEqual(['slow-gate', 'review-missing']);
  });

  // Each pair differs in one thing only: the same run asks for the review, or stops.
  it.each<[string, Options, Options]>([
    ['an outside receipt on the earlier assessment fails the head', { outsideReceipt: 'pass' }, { outsideReceipt: 'fail' }],
    ['the earlier assessment cannot be read', { receiptRead: 'read' }, { receiptRead: 'throws' }],
    ['the earlier assessment at the head is missing', { receiptRead: 'read' }, { receiptRead: 'missing' }],
    ['the receipt of the passed code review is gone', {}, { lostReceipt: 'code-review' }],
    ['the receipt of the passed brief check is gone', {}, { lostReceipt: 'brief-check' }],
    ['an attempt without an assessment got as far as a gate', { extraAttempt: 'idle' }, { extraAttempt: 'gated' }],
    ['the prepare entry of an attempt without an assessment is gone', { extraAttempt: 'idle' }, { extraAttempt: 'unprepared' }],
  ])('asks for the review, but not when %s', async (_name, asks, stops) => {
    const asked = await scenario(asks);
    await firstSlowFailure(asked);
    await asked.fixRound();
    expect(await asked.toEnd()).toEqual(OPENED);
    expect(asked.reviews).toMatchObject([{ attemptId: 'attempt-2', kind: 'code-review' }]);

    const stopped = await scenario(stops);
    await firstSlowFailure(stopped);
    await stopped.fixRound();
    expect(await stopped.toEnd()).toMatchObject(REFUSED);
    expect(stopped.reviews).toEqual([]);
    expect(await stopped.accepts()).toEqual(['slow-gate', 'review-missing']);
  });

  it('takes a blocker the new review raises to the next fix round', async () => {
    const run = await scenario({ newBlocker: true });
    await firstSlowFailure(run);
    await run.fixRound();
    let result = await run.advance();
    for (let i = 0; i < 8 && !(result.outcome === 'entered' && result.state === 'fixing'); i += 1) {
      result = await run.advance();
    }
    expect(result).toEqual({ outcome: 'entered', state: 'fixing' });
    expect(run.reviews).toHaveLength(1);
    expect(await run.accepts()).toEqual(['slow-gate', 'review-missing', 'review-findings']);
  });

  it('resumes a run parked with no detail: it asks for the review and accepts', async () => {
    const run = await scenario();
    await firstSlowFailure(run);
    await run.fixRound();
    await run.conduct('accepting');
    // What an older build journalled for the refused second run, then parked on.
    const old = buildLaneRunStepKey({
      runId: RUN_ID, round: 1, step: 'accept', seatIndex: 0, attemptOrdinal: null, head12: HEAD.slice(0, 12), retry: 1,
    });
    if (!old.ok) throw new Error('fixture key');
    await run.runJournal.append(laneRunIntentEntry('01JB0000000000000000000096', RUN_ID, old.key, null, NOW));
    await run.runJournal.append(laneRunResultEntry('01JB0000000000000000000097', RUN_ID, old.key, 'completed', 'acceptance-rejected', NOW));
    await run.conduct('parked');
    await run.conduct('accepting');
    expect(await run.toEnd()).toEqual(OPENED);
    expect(run.reviews).toMatchObject([{ attemptId: 'attempt-2', kind: 'code-review' }]);
  });
});

/** Advances until the first attempt goes to its fix round, its code review included. */
async function toFixing(run: Awaited<ReturnType<typeof scenario>>): Promise<void> {
  let result = await run.advance();
  for (let i = 0; i < 6 && !(result.outcome === 'entered' && result.state === 'fixing'); i += 1) {
    result = await run.advance();
  }
  expect(result).toEqual({ outcome: 'entered', state: 'fixing' });
}

describe('a failed review whose findings are all out of scope', () => {
  const twoSeats = { fixHead: OTHER_HEAD, largeDiff: true, reviewSeats: ['qwen-4', 'mistral-9'] };

  it('is read as passed at acceptance too: the head gets the second review it needs, not a fix round', async () => {
    const run = await scenario({ ...twoSeats, briefFindings: [{ severity: 'major', filePath: UNCHANGED_FILE }] });
    await firstSlowFailure(run);
    await run.fixRound();
    expect(await run.toEnd()).toEqual(OPENED);
    expect(await run.accepts()).toEqual(['slow-gate', 'second-review-required', 'accepted']);
    expect(await run.reviewResults()).toEqual([
      ['review-passed', 'out-of-scope-findings'], ['review-passed', null], ['review-passed', null],
    ]);
    expect(run.reviews.map((request) => [request.kind, request.reviewerModel])).toEqual([
      ['brief-check', 'mistral-9'], ['code-review', 'mistral-9'], ['code-review', 'qwen-4'],
    ]);
  });

  it('goes to a fix round before acceptance when one finding is in scope', async () => {
    const run = await scenario({
      ...twoSeats,
      briefFindings: [{ severity: 'major', filePath: UNCHANGED_FILE }, { severity: 'major', filePath: CHANGED_FILE }],
    });
    await firstSlowFailure(run);
    await run.fixRound();
    let result = await run.advance();
    for (let i = 0; i < 4 && !(result.outcome === 'entered' && result.state === 'fixing'); i += 1) {
      result = await run.advance();
    }
    expect(result).toEqual({ outcome: 'entered', state: 'fixing' });
    expect(await run.reviewResults()).toEqual([['review-failed', null]]);
    expect(await run.accepts()).toEqual(['slow-gate']);
  });

  it.each([false, true])('is no cause of a rejection for another reason: the run parks without review findings (by request id: %s)', async (briefByRequestOnly) => {
    const run = await scenario({
      briefByRequestOnly, fixHead: OTHER_HEAD, missingCheck: true, briefFindings: [{ severity: 'major', filePath: UNCHANGED_FILE }],
    });
    await firstSlowFailure(run);
    await run.fixRound();
    expect(await run.toEnd()).toMatchObject(REFUSED);
    expect(await run.accepts()).not.toContain('review-findings');
    const parked = (await run.runRepo.get(RUN_ID))?.parked;
    expect(parked?.reason).toBe('acceptance-rejected');
    expect(parked?.findings).toBeUndefined();
  });

  it.each([false, true])('reads a code review the same way at acceptance (rejected for another reason: %s)', async (missingCheck) => {
    const run = await scenario({
      fixHead: OTHER_HEAD, missingCheck, codeFindings: { [OTHER_HEAD]: [{ severity: 'major', filePath: UNCHANGED_FILE }] },
    });
    await toFixing(run);
    await run.fixRound();
    expect(await run.toEnd()).toMatchObject(missingCheck ? REFUSED : OPENED);
    expect(await run.reviewResults()).toEqual([['review-passed', null], ['review-passed', 'out-of-scope-findings']]);
    expect(await run.accepts()).not.toContain('review-findings');
    expect((await run.runRepo.get(RUN_ID))?.parked?.findings).toBeUndefined();
  });

  it('carries the store\'s scope mark on both receipt reads, and only then', async () => {
    for (const [filePath, mark] of [[UNCHANGED_FILE, true], [CHANGED_FILE, undefined]] as const) {
      const run = await scenario({ ...twoSeats, briefFindings: [{ severity: 'major', filePath }] });
      await firstSlowFailure(run);
      await run.fixRound();
      await run.advance();
      const at = { attemptId: 'attempt-2', candidateHeadSha: OTHER_HEAD };
      const latest = await run.receipts.findLatestReceiptOfKind({ ...at, kind: 'brief-check' });
      const asked = await run.receipts.findReviewReceipt({ ...at, requestId: run.reviews[0]!.requestId });
      for (const read of [latest, asked]) {
        expect(read).toMatchObject({ outcome: 'found', receipt: { verdict: 'failed' } });
        expect(read.outcome === 'found' ? read.receipt.clearedByScope : null).toBe(mark);
      }
    }
  });
});

describe('the code review after a fix round, when the earlier one passed by its scope', () => {
  const OUTSIDE: NewFinding = { severity: 'major', filePath: UNCHANGED_FILE };

  /** Runs to the end of the second attempt's code review; answers that request and its journalled result. */
  async function secondReview(options: Options, firstFindings: readonly NewFinding[] = [OUTSIDE]) {
    const run = await scenario({
      fixHead: OTHER_HEAD, fixFiles: [CHANGED_FILE], ...options, codeFindings: { [HEAD]: firstFindings, ...options.codeFindings },
    });
    await toFixing(run);
    await run.fixRound();
    for (let i = 0; i < 8 && (await run.reviewResults()).length < 2; i += 1) await run.advance();
    const request = run.reviews.find((asked) => asked.kind === 'code-review' && asked.candidateHeadSha === OTHER_HEAD);
    expect(request).toBeDefined();
    const first = (await run.runJournal.listForRun(RUN_ID))
      .filter((entry) => entry.kind === 'result' && entry.key?.includes('/r0/code-review/') === true)
      .map((entry) => [entry.reasonCode, entry.detail]);
    return { reReview: request!.reReview, result: (await run.reviewResults())[1], first };
  }
  const finds = (...found: readonly NewFinding[]): Options => ({ codeFindings: { [OTHER_HEAD]: found } });

  it('is a full review: the request carries no earlier findings and no fix-only scope', async () => {
    expect(await secondReview({})).toMatchObject({ reReview: undefined, result: ['review-passed', null] });
  });

  // `answerLost`: the receipt is read back by the reconcile instead, which must decide the same.
  describe.each([false, true])('answer lost: %s', (answerLost) => {
    it.each<[string, NewFinding, readonly string[]]>([
      ['a major in a file the lane changed, outside the fix', { severity: 'major', filePath: CHANGED_FILE }, []],
      ['a major in a file only the fix touched', { severity: 'major', filePath: RESTORED_FILE }, [RESTORED_FILE]],
      ['a blocker in a file the lane never changed', { severity: 'blocker', filePath: UNCHANGED_FILE }, [CHANGED_FILE]],
      ['a blocker without a file', BLOCKER, [CHANGED_FILE]],
      ['a major without a file', { severity: 'major', filePath: null }, [CHANGED_FILE]],
    ])('fails on %s', async (_name, finding, fixFiles) => {
      const { reReview, result } = await secondReview({ ...finds(finding), fixFiles, answerLost });
      expect(result?.[0]).toBe('review-failed');
      expect(reReview).toBeUndefined();
    });

    it('still passes a major outside both the lane and the fix', async () => {
      const { result } = await secondReview({ ...finds(OUTSIDE), answerLost });
      expect(result).toEqual(['review-passed', 'out-of-scope-findings']);
    });

    it('keeps the strict verdict when the files of the fix cannot be read', async () => {
      const { reReview, result } = await secondReview({ ...finds(OUTSIDE), fixFiles: null, answerLost });
      expect(reReview).toBeUndefined();
      expect(result).toEqual(['review-failed', 'fix-files-unreadable']);
    });
  });

  it('is a full review too when the earlier receipt, passed by its step, held a blocker', async () => {
    expect((await secondReview({}, [{ severity: 'blocker', filePath: UNCHANGED_FILE }])).reReview).toBeUndefined();
  });

  it.each([UNCHANGED_FILE, CHANGED_FILE])('is a full review when a review with a citation past the end of %s was superseded', async (filePath) => {
    const { reReview, result, first } = await secondReview({
      firstReviews: [[{ severity: 'major', filePath, line: FILE_LINES + 1 }], [OUTSIDE]],
    });
    expect(first).toEqual([['review-unknown', 'citation-invalid'], ['review-passed', 'out-of-scope-findings']]);
    expect(reReview).toBeUndefined();
    expect(result).toEqual(['review-passed', null]);
  });

  it('reads a receipt whose request was scoped to the fix as a full one: the request leaves no record of its scope', async () => {
    const run = await scenario({ fixHead: OTHER_HEAD, fixFiles: [], codeFindings: { [HEAD]: [OUTSIDE] } });
    await toFixing(run);
    await run.fixRound();
    for (let i = 0; i < 4 && (await run.reviewResults()).length < 1; i += 1) await run.advance();
    await run.conduct('code-review');
    // Asked by an earlier build: only the intent and, later, the receipt exist.
    const requestId = 'review-01JB0000000000000000000A09';
    await run.runJournal.append(laneRunIntentEntry('01JB0000000000000000000095', RUN_ID, stepKey(1, 'code-review', OTHER_HEAD), requestId, NOW));
    await run.recordReview('attempt-2', requestId, 'code-review', 'qwen-4', [{ severity: 'major', filePath: CHANGED_FILE }]);
    expect(await run.advance()).toMatchObject({ result: 'reconciled', reasonCode: 'review-failed' });
    expect(run.reviews.filter((asked) => asked.attemptId === 'attempt-2' && asked.kind === 'code-review')).toEqual([]);
  });

  describe('over every order of up to three earlier reviews of the head', () => {
    const KINDS = ['brief-check', 'code-review'] as const;
    const RESULTS = ['passed', 'cleared', 'failed', 'unknown', 'superseded'] as const;
    type Earlier = readonly [(typeof KINDS)[number], (typeof RESULTS)[number]];
    const single: Earlier[] = KINDS.flatMap((kind) => RESULTS.map((result) => [kind, result] as const));
    const code = single.filter(([kind]) => kind === 'code-review');
    const orders: Earlier[][] = [
      ...single.map((a) => [a]),
      ...single.flatMap((a) => single.map((b) => [a, b])),
      ...code.flatMap((a) => code.flatMap((b) => code.map((c) => [a, b, c]))),
    ];

    /** Stores and journals the reviews as their steps would, then answers the next code review's scope. */
    async function scopeAfter(order: readonly Earlier[]) {
      const run = await scenario({ fixHead: OTHER_HEAD, fixFiles: [CHANGED_FILE], codeFindings: {} });
      for (const [index, [kind, result]] of order.entries()) {
        const requestId = `review-01JB0000000000000000000B0${index}`;
        const key = `${stepKey(0, kind)}/retry${index + 1}`;
        const found = result === 'cleared' ? [OUTSIDE] : result === 'failed' || result === 'superseded' ? [{ severity: 'major' as const, filePath: CHANGED_FILE }] : [];
        const receipt = await run.recordReview('attempt-1', requestId, kind, 'qwen-4', found, result === 'unknown' ? 'unknown' : undefined);
        const at = { attemptId: 'attempt-1', candidateHeadSha: HEAD };
        if (result === 'cleared') {
          expect(await run.receipts.recordOutOfScope({ ...at, findingIds: receipt.findings.map((finding) => finding.findingId) })).toEqual({ outcome: 'recorded' });
        }
        if (result === 'superseded') {
          expect(await run.receipts.recordSupersession({ ...at, receiptId: receipt.id, supersedingReviewKey: key })).toEqual({ outcome: 'recorded' });
        }
        await run.step(
          key,
          result === 'failed' ? 'review-failed' : result === 'passed' || result === 'cleared' ? 'review-passed' : 'review-unknown',
          result === 'cleared' ? 'out-of-scope-findings' : result === 'superseded' ? 'citation-invalid' : null,
          requestId,
        );
      }
      await run.fixRound();
      for (let i = 0; i < 8 && (await run.reviewResults()).length < 2; i += 1) await run.advance();
      const request = run.reviews.find((asked) => asked.kind === 'code-review');
      expect(request).toBeDefined();
      return request!.reReview;
    }

    it('a scoped request lists a finding, exactly when a code review that counts at acceptance failed in scope', async () => {
      for (const order of orders) {
        const counts = order.some(([kind, result], index) =>
          kind === 'code-review' &&
          (result === 'failed' ||
            (result === 'superseded' &&
              !order.slice(index + 1).some(([k, r]) => k === kind && (r === 'passed' || r === 'cleared')))));
        const reReview = await scopeAfter(order);
        expect([order, reReview === undefined ? 'full' : reReview.priorFindings.length > 0]).toEqual([order, counts ? true : 'full']);
      }
    }, 60_000);
  });

  it('still lists an earlier finding whose scope cannot be read again', async () => {
    const { reReview } = await secondReview({ earlierScopeGone: true });
    expect(reReview).toMatchObject({ fixBaseSha: HEAD, priorFindings: [{ severity: 'major', filePath: UNCHANGED_FILE }] });
  });
});
