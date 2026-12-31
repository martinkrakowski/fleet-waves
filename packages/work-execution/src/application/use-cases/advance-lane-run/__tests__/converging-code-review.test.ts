/**
 * `policy.conductor.convergingReviews`: a code review after a fix round that may keep new findings on earlier lines for
 * later. The real use case runs over in-memory stores; the reviewer, the git reads and the recorder are fakes. The
 * same situation with the switch off shows what the review does without the rule.
 */

import {
  EvidenceAssessment,
  EvidenceAssessmentRepositoryAdapter,
  InspectAcceptanceEvidenceUseCase,
  OpenEvidenceAssessmentUseCase,
  RecordFindingDispositionUseCase,
  assessmentIdForAttempt,
  type ReviewFindingRecord,
  type ReviewKind,
  type ReviewReceiptRecord,
} from '@fleet/evidence-and-acceptance';
import { describe, expect, it } from 'vitest';

import type { AttemptRecord } from '../../../../domain/execution-records.js';
import { LaneRun } from '../../../../domain/entities/LaneRun.js';
import { ORIGINAL_BRIEF_MARKER } from '../../../../domain/lane-run-handover.js';
import { buildLaneRunStepKey } from '../../../../domain/lane-run-keys.js';
import { laneRunConductEntry, laneRunIntentEntry, laneRunResultEntry } from '../../../../domain/lane-run-step-facts.js';
import type { LaneRunStateValue } from '../../../../domain/value-objects/LaneRunState.vo.js';
import { AttemptRepositoryAdapter } from '../../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { sha256HexDigest } from '../../../../infrastructure/adapters/AttemptArtifactAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { ReviewAssessmentAdapter } from '../../../../infrastructure/adapters/ReviewAssessmentAdapter.adapter.js';
import { ReviewRequestAdapter } from '../../../../infrastructure/adapters/ReviewRequestAdapter.adapter.js';
import type { PrepareFixAttemptRequest } from '../../../ports/in/PrepareFixAttemptPort.in-port.js';
import type {
  RecordOutOfScopeRequest,
  RecordOutOfScopeResult,
  ReviewReceiptSummary,
  ReviewRequest,
  ReviewRequestFinding,
} from '../../../ports/out/ReviewRequestPort.out-port.js';
import { AdvanceLaneRunUseCase, type AdvanceLaneRunDependencies } from '../../AdvanceLaneRunUseCase.use-case.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-10-27T10:00:00.000Z';
const LATER = '2026-10-27T10:01:00.000Z';
const HOLDER = 'driver';
const BASE = 'd'.repeat(40);
/** The collected heads of the rounds 0, 1 and 2. */
const HEADS = ['a'.repeat(40), 'b'.repeat(40), 'c'.repeat(40)] as const;
const MODEL = 'review-model-1';
const OTHER_MODEL = 'review-model-2';
const PROSE = `# Fix round\n\n${ORIGINAL_BRIEF_MARKER}\n\n## Original brief (task reference; the numbered items above take priority)\n\n# Task\n`;
const MANIFEST = JSON.stringify({
  workOrderId: 'wo-1',
  projectId: 'project-1',
  taskId: 'task-1',
  laneId: 'lane-1',
  repository: 'example/repo',
  baseCommit: BASE,
  policyRevision: 'policy-1',
  modelAssignment: { model: 'model-1', variant: 'default', fallbackModel: 'fallback-model', seatTool: 'opencode' },
  independentReviewer: MODEL,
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
  prNotes: { hardToUndo: 'undo', assumptions: 'assume', challengeThis: 'challenge' },
});

type Step = 'brief-check' | 'code-review' | 'accept';

function keyOf(step: Step, round: number, head: string = HEADS[round]!, retry: number | null = null): string {
  const built = buildLaneRunStepKey({
    runId: RUN_ID, round, step, seatIndex: 0, attemptOrdinal: null, head12: head.slice(0, 12), retry,
  });
  if (!built.ok) {
    throw new Error('fixture must build a key');
  }
  return built.key;
}

const attemptId = (round: number): string => `attempt-${round + 1}`;

function attemptOf(round: number, headCommit: string, requestedModel: string): AttemptRecord {
  return {
    id: attemptId(round),
    workOrderId: 'wo-1',
    kind: round === 0 ? 'initial' : 'fix',
    fixNumber: round as 0 | 1,
    priorAttemptId: round === 0 ? null : attemptId(round - 1),
    worktreePath: '/tmp/opencode/wo-1/wt-1',
    baseCommit: BASE,
    state: 'collected',
    outcome: null,
    briefDigest: sha256HexDigest(`${PROSE}\n${MANIFEST}`),
    briefPackagePath: '.lane/brief-package',
    sessionId: null,
    completionReceipt: {
      attemptId: attemptId(round),
      sessionId: 'session-1',
      endedAtIso: NOW,
      authoritative: true,
      exitStatus: 0,
      stoppedByRequest: false,
    },
    artifacts: { headCommit, commitsSinceBase: [headCommit], collectedArtifactPaths: [], notes: 'present' },
    runner: { kind: 'opencode', remotePort: 4166, host: 'lane-alias', hostName: 'lane-host', agent: null, model: null, variant: null },
    seatPlan: {
      version: 1,
      'first-pass': [{ id: 'fp-1', model: 'model-1', tool: 'opencode' }],
      fix: [{ id: 'fx-1', model: 'model-1', tool: 'opencode' }],
      review: [{ id: 'rev-1', model: requestedModel, tool: 'opencode' }],
    },
    seatSelection: { role: 'first-pass', seatIndex: 0, seatId: 'fp-1', model: 'model-1', tool: 'opencode', variant: null, agent: null },
    stopReason: 'none',
    createdAtIso: NOW,
    updatedAtIso: NOW,
  };
}

const PRIOR: ReviewRequestFinding = {
  findingId: 'rcpt-prior:f-1', severity: 'major', summary: 'the parser takes an empty name', filePath: 'src/a.ts', line: 11,
};
const RESOLVED: ReviewRequestFinding = {
  findingId: 'rcpt-new:r-1', severity: 'nit', summary: '[resolved] rcpt-prior:f-1 fixed', filePath: 'src/a.ts', line: 11,
};
/** A tagged major in a file of the fix, on a line the fix did not touch: only the converging rule keeps it for later. */
const TAGGED: ReviewRequestFinding = {
  findingId: 'rcpt-new:f-1', severity: 'major', summary: '[earlier:robustness] the retry has no upper bound', filePath: 'src/a.ts', line: 40,
};
const finding = (over: Partial<ReviewRequestFinding>): ReviewRequestFinding => ({ ...TAGGED, findingId: 'rcpt-new:f-2', ...over });
/** An untagged major in a file the fix did not touch: the re-review scope keeps it for later, the converging rule does not. */
const UNTAGGED_ELSEWHERE = finding({ summary: 'the helper is hard to read', filePath: 'src/other.ts', line: 4 });
/** Four tagged majors on lines the fix did not touch: only the rule's limit of three tells them apart. */
const TAGGED_ONE: ReviewRequestFinding = {
  findingId: 'rcpt-new:t-1', severity: 'major', summary: '[earlier:robustness] the first helper has no ceiling',
  filePath: 'src/a.ts', line: 20,
};
const TAGGED_TWO: ReviewRequestFinding = {
  findingId: 'rcpt-new:t-2', severity: 'major', summary: '[earlier:test] the second branch has no example',
  filePath: 'src/a.ts', line: 30,
};
const TAGGED_THREE: ReviewRequestFinding = {
  findingId: 'rcpt-new:t-3', severity: 'major', summary: '[earlier:clarity] the third name is not obvious',
  filePath: 'src/a.ts', line: 40,
};
const TAGGED_FOUR: ReviewRequestFinding = {
  findingId: 'rcpt-new:t-4', severity: 'major', summary: '[earlier:robustness] the fourth value is not checked',
  filePath: 'src/a.ts', line: 50,
};

interface Options {
  readonly on?: boolean;
  readonly tier?: 1 | 2;
  readonly round?: 1 | 2;
  readonly detached?: boolean;
  readonly state?: LaneRunStateValue;
  /** The model of the review seat that is asked now. */
  readonly requestedModel?: string;
  /** Whether round 0 also had a brief check with a verdict. */
  readonly briefCheck?: boolean;
  /** The heads of the rounds, when not `HEADS`. */
  readonly heads?: readonly string[];
  /** The model of a later review of the first head that this run did not ask for. */
  readonly foreignReviewBy?: string;
  readonly artifacts?: Partial<AdvanceLaneRunDependencies['artifactPort']>;
  /** The receipts are stored in the real in-memory evidence store and read back from it. */
  readonly realStore?: boolean;
}

async function harnessOf(options: Options = {}) {
  const round = options.round ?? 1;
  const heads = options.heads ?? HEADS;
  const real = options.realStore === true;
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attemptRepo = new AttemptRepositoryAdapter();
  // The real in-memory evidence stack: a receipt is stored in the assessment of its attempt and read back from it.
  const assessments = new EvidenceAssessmentRepositoryAdapter();
  const open = new OpenEvidenceAssessmentUseCase({ repo: assessments });
  const inspector = new InspectAcceptanceEvidenceUseCase({ repo: assessments });
  const dispositions = new RecordFindingDispositionUseCase({ repo: assessments });
  const receipts = new ReviewRequestAdapter({
    recordFindingDisposition: (request) => dispositions.recordFindingDisposition(request),
    inspectAcceptanceEvidence: (request) => inspector.inspectAcceptanceEvidence(request),
  });
  let minted = 0;
  const newUlid = (): string => `01JB00000000000000000000${String(minted++).padStart(2, '0')}`;
  const attempts = heads.slice(0, round + 1).map((head, index) => attemptOf(index, head, options.requestedModel ?? MODEL));
  const created = LaneRun.create({
    version: 1,
    runId: RUN_ID,
    workOrderId: 'wo-1',
    tier: options.tier ?? 2,
    seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null },
    round,
    attemptIds: attempts.map((attempt) => attempt.id),
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: 'policy-1',
  });
  if (!created.success) {
    throw new Error('fixture must be a valid run');
  }
  await runRepo.create(created.value.toRecord());
  await runRepo.acquireLease(RUN_ID, { holderId: HOLDER, observedFence: 0, leaseUntilIso: '2026-10-27T10:09:00.000Z', nowIso: NOW });
  for (const attempt of attempts) {
    await attemptRepo.saveAttempt(attempt);
  }

  /** The evidence store: receipts by attempt, in the order they were recorded. */
  const stored: { readonly attemptId: string; readonly receipt: ReviewReceiptSummary }[] = [];
  const requests: ReviewRequest[] = [];
  const recorded: RecordOutOfScopeRequest[] = [];
  const fixes: PrepareFixAttemptRequest[] = [];
  const fakes = {
    findings: [RESOLVED, TAGGED] as readonly ReviewRequestFinding[],
    receiptModel: undefined as string | undefined,
    record: async (_request: RecordOutOfScopeRequest): Promise<RecordOutOfScopeResult> => ({ outcome: 'recorded' }),
    /** A stopped process: the result of the step never reaches the journal. */
    stopBeforeResult: false,
  };
  /** The assessment of an attempt, opened when it is not there yet. */
  const ensureAssessment = async (owner: string, head: string): Promise<void> => {
    await open.openEvidenceAssessment({
      attemptId: owner, projectId: 'project-1', candidateHeadSha: head, policyRevision: 'policy-1',
      implementerModel: 'model-1', requiredChecks: ['check-1'], nowIso: LATER,
    });
  };
  /** A receipt stored in the assessment of its attempt, as the evidence store keeps it. */
  const appendReceipt = async (record: ReviewReceiptRecord): Promise<void> => {
    if ((await assessments.findAssessmentById(record.assessmentId)) === null) {
      await ensureAssessment(record.attemptId, record.candidateHeadSha);
    }
    const aggregate = EvidenceAssessment.fromRecord((await assessments.findAssessmentById(record.assessmentId))!);
    aggregate.appendReviewReceipt(record, LATER);
    await assessments.saveAssessment(aggregate.toRecord());
  };
  /** The findings of a receipt, as the evidence store keeps them. */
  const findingsOf = (findings: readonly ReviewRequestFinding[]): ReviewFindingRecord[] =>
    findings.map((finding) => ({
      findingId: finding.findingId,
      severity: finding.severity,
      summary: finding.summary,
      filePath: finding.filePath,
      line: finding.line,
      state: 'unresolved',
      dispositionReason: null,
      dispositionEvidenceRef: null,
    }));
  /** The stored receipt of a review, as the evidence store keeps it. */
  const receiptRecordOf = (input: {
    readonly id: string;
    readonly attemptId: string;
    readonly head: string;
    readonly kind: ReviewKind;
    readonly requestId: string;
    readonly reviewerModel: string;
    readonly implementerModel: string;
    readonly policyRevision: string;
    readonly findings: readonly ReviewRequestFinding[];
    readonly failed: boolean;
  }): ReviewReceiptRecord => ({
    id: input.id,
    assessmentId: assessmentIdForAttempt(input.attemptId),
    projectId: 'project-1',
    attemptId: input.attemptId,
    candidateHeadSha: input.head,
    reviewerModel: input.reviewerModel,
    implementerModel: input.implementerModel,
    readOnlyVerified: true,
    result: input.failed ? 'fail' : 'pass',
    findings: findingsOf(input.findings),
    evidenceRef: 'ref',
    policyRevision: input.policyRevision,
    completedAtIso: LATER,
    kind: input.kind,
    requestId: input.requestId,
  });
  const review = async (request: ReviewRequest): Promise<ReviewReceiptSummary> => {
    const reviewerModel = fakes.receiptModel ?? request.reviewerModel;
    const receipt: ReviewReceiptSummary = {
      receiptId: `rcpt-${stored.length}`,
      requestId: request.requestId,
      kind: request.kind,
      reviewerModel,
      candidateHeadSha: request.candidateHeadSha,
      verdict: fakes.findings.some(({ severity }) => severity === 'blocker' || severity === 'major') ? 'failed' : 'passed',
      findings: fakes.findings,
    };
    stored.push({ attemptId: request.attemptId, receipt });
    if (real) {
      await appendReceipt(receiptRecordOf({
        id: `rcpt-${request.requestId}`,
        attemptId: request.attemptId,
        head: request.candidateHeadSha,
        kind: request.kind,
        requestId: request.requestId,
        reviewerModel,
        implementerModel: request.implementerModel,
        policyRevision: request.policyRevision,
        findings: fakes.findings,
        failed: receipt.verdict === 'failed',
      }));
    }
    return receipt;
  };
  const append = runJournal.append.bind(runJournal);
  runJournal.append = async (...args: Parameters<typeof append>) => {
    if (fakes.stopBeforeResult && args[0].kind === 'result') {
      throw new Error('stopped');
    }
    return append(...args);
  };
  const deps: AdvanceLaneRunDependencies = {
    runRepo,
    runJournal,
    attemptRepo,
    executionJournal: new ExecutionJournalAdapter(),
    artifactPort: {
      readTrackedPaths: async () => ['src/a.ts', 'src/other.ts'],
      readChangedPaths: async (_worktree, base) => (base === BASE ? ['src/a.ts', 'src/other.ts'] : ['src/a.ts']),
      readChangedLineRanges: async () => [{ path: 'src/a.ts', ranges: [{ first: 10, last: 12 }] }],
      readFileLineCount: async () => 50,
      readBriefManifest: async () => MANIFEST,
      readBriefFile: async () => PROSE,
      verifyArtifactManifest: async () => ({ outcome: 'sealed' }) as never,
      ...options.artifacts,
    },
    reconcileAttempt: {
      reconcileAttempt: async () => ({
        outcome: 'active',
        attempt: attempts[attempts.length - 1]!,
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
    newUlid,
    computeDigest: sha256HexDigest,
    sameModelFamily: (left, right) => left === right,
    reviewAssessment: real
      ? new ReviewAssessmentAdapter({ openEvidenceAssessment: (request) => open.openEvidenceAssessment(request) })
      : { openReviewAssessment: async () => ({ outcome: 'open' }) },
    workOrderRepo: {
      findWorkOrderById: async () => ({
        id: 'wo-1',
        projectId: 'project-1',
        taskId: 'task-1',
        laneId: 'lane-1',
        repository: 'example/repo',
        baseCommit: BASE,
        ownedPaths: ['src/mine.ts'],
        policyRevision: 'policy-1',
        prerequisiteWorkOrderIds: [],
        state: 'reviewing',
        revision: 1,
        createdAtIso: NOW,
        updatedAtIso: NOW,
      }),
    },
    reviewRequest: {
      requestReview: async (request) => {
        requests.push(request);
        return { outcome: 'receipt', receipt: await review(request) };
      },
      findReviewReceipt: async (request) => {
        if (real) {
          return receipts.findReviewReceipt(request);
        }
        const found = stored.find(({ attemptId: owner, receipt }) => owner === request.attemptId && receipt.requestId === request.requestId);
        return found === undefined ? { outcome: 'not-found' } : { outcome: 'found', receipt: found.receipt };
      },
      findLatestReceiptOfKind: async (request) => {
        if (real) {
          return receipts.findLatestReceiptOfKind(request);
        }
        const found = [...stored].reverse().find(
          ({ attemptId: owner, receipt }) =>
            owner === request.attemptId && receipt.kind === request.kind && receipt.candidateHeadSha === request.candidateHeadSha,
        );
        return found === undefined ? { outcome: 'not-found' } : { outcome: 'found', receipt: found.receipt };
      },
      recordOutOfScope: async (request) => {
        recorded.push(request);
        const answered = await fakes.record(request);
        return real && answered.outcome === 'recorded' ? receipts.recordOutOfScope(request) : answered;
      },
    },
    prepareFixAttempt: {
      prepareFixAttempt: async (request) => {
        fixes.push(request);
        return { outcome: 'refused', reason: 'not part of this test' };
      },
    },
    prepareBrief: {
      prepareBriefPackage: async () => ({ outcome: 'rejected', reason: 'not part of this test' }) as never,
      previewBriefPackage: async () => ({ outcome: 'rejected', reason: 'not part of this test' }) as never,
    },
    detachedReviews: options.detached === true,
    reviewJobs: {
      reserve: async () => ({ outcome: 'reserved' }),
      start: async (job) => {
        requests.push(job.request);
        return { outcome: 'started', startedAtSec: 1, deadlineSec: 2 };
      },
      status: async () => ({ state: 'running', startedAtSec: 1, deadlineSec: 2 }),
    },
    ...(options.on === undefined ? {} : { convergingReviews: options.on }),
  };

  const journal = async (entry: Parameters<typeof append>[0]): Promise<void> => {
    expect((await append(entry)).outcome).toBe('appended');
  };
  const receiptAt = async (at: number, kind: 'brief-check' | 'code-review', requestId: string, over: Partial<ReviewReceiptSummary>): Promise<void> => {
    const owner = attemptId(at);
    const head = heads[at]!;
    const findings = over.findings ?? [];
    if (real) {
      await ensureAssessment(owner, head);
      await appendReceipt(receiptRecordOf({
        id: `rcpt-${requestId}`,
        attemptId: owner,
        head,
        kind,
        requestId,
        reviewerModel: over.reviewerModel ?? MODEL,
        implementerModel: 'model-1',
        policyRevision: 'policy-1',
        findings,
        failed: (over.verdict ?? 'passed') === 'failed',
      }));
      return;
    }
    stored.push({
      attemptId: owner,
      receipt: {
        receiptId: `rcpt-${requestId}`,
        requestId,
        kind,
        reviewerModel: MODEL,
        candidateHeadSha: head,
        verdict: 'passed',
        findings: [],
        ...over,
      },
    });
  };
  const reviewed = async (step: 'brief-check' | 'code-review', at: number, findings: readonly ReviewRequestFinding[], reason: 'review-passed' | 'review-failed') => {
    const requestId = `review-${step}-${at}`;
    const key = keyOf(step, at, heads[at]);
    await journal(laneRunIntentEntry(newUlid(), RUN_ID, key, requestId, NOW));
    await journal(laneRunResultEntry(newUlid(), RUN_ID, key, 'completed', reason, NOW));
    await receiptAt(at, step, requestId, { verdict: findings.length > 0 ? 'failed' : 'passed', findings });
  };
  if (options.briefCheck !== false) {
    await reviewed('brief-check', 0, [], 'review-passed');
  }
  await reviewed('code-review', 0, [PRIOR], 'review-failed');
  if (options.foreignReviewBy !== undefined) {
    await receiptAt(0, 'code-review', 'review-of-another-run', { reviewerModel: options.foreignReviewBy });
  }
  const state = options.state ?? 'code-review';
  await journal(laneRunConductEntry(newUlid(), RUN_ID, state, NOW));
  if (state === 'awaiting-premerge') {
    await journal(laneRunIntentEntry(newUlid(), RUN_ID, keyOf('accept', round), null, NOW));
    await journal(laneRunResultEntry(newUlid(), RUN_ID, keyOf('accept', round), 'completed', 'accepted', NOW));
  }
  /** The outcome, reason and detail of the code review of one round, as journalled. */
  const verdictAt = async (at: number, retry: number | null = null) => {
    const results = (await runJournal.listForKey(keyOf('code-review', at, heads[at]!, retry))).filter((entry) => entry.kind === 'result');
    return results.map(({ reasonCode, detail }) => [reasonCode, detail]);
  };
  return {
    fakes,
    requests,
    recorded,
    fixes,
    attempts,
    runRepo,
    runJournal,
    attemptRepo,
    assessments,
    receipts,
    newUlid,
    /** The detached job records its receipt. */
    finishJob: async () => review(requests[0]!),
    /** The outcome, reason and detail of the code review of this round, as journalled. */
    verdict: async (retry: number | null = null) => verdictAt(round, retry),
    verdictAt,
    advance: (over?: { readonly on?: boolean }) =>
      new AdvanceLaneRunUseCase(over === undefined ? deps : { ...deps, convergingReviews: over.on })
        .advanceLaneRun({ runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, halted: false, nowIso: LATER }),
  };
}

type Harness = Awaited<ReturnType<typeof harnessOf>>;

const KEPT = [['review-passed', 'follow-up-findings']];
const FAILED = [['review-failed', null]];
const followUpOf = (...findingIds: string[]): RecordOutOfScopeRequest => ({
  attemptId: attemptId(1), candidateHeadSha: HEADS[1], findingIds, basis: 'follow-up',
});
const throwing = async (): Promise<never> => {
  throw new Error('unreadable');
};

async function reviewedWith(options: Options, set: Partial<Harness['fakes']> = {}): Promise<Harness> {
  const harness = await harnessOf(options);
  Object.assign(harness.fakes, set);
  await harness.advance();
  return harness;
}

/** The review ran with the switch on exactly as with it off, for a finding each of the two rules judges in another way. */
async function expectAsToday(options: Options, set: Partial<Harness['fakes']> = {}): Promise<void> {
  for (const findings of [[RESOLVED, TAGGED], [RESOLVED, UNTAGGED_ELSEWHERE]]) {
    const on = await reviewedWith({ ...options, on: true }, { ...set, findings });
    const off = await reviewedWith({ ...options, on: false }, { ...set, findings });
    expect(on.requests).toHaveLength(1);
    expect(on.requests).toEqual(off.requests);
    expect(on.requests[0]!.reReview).toBeDefined();
    expect(on.requests[0]!.reReview).not.toHaveProperty('converging');
    expect(await on.verdict()).toEqual(findings.includes(TAGGED) ? FAILED : KEPT);
    expect(await on.verdict()).toEqual(await off.verdict());
    expect(on.recorded).toEqual(off.recorded);
  }
}

/** The numbered findings of the fix round that follows a failed review. */
async function handoverOf(harness: Harness): Promise<readonly string[]> {
  for (let step = 0; step < 3 && harness.fixes.length === 0; step += 1) {
    await harness.advance();
  }
  expect(harness.fixes).toHaveLength(1);
  return harness.fixes[0]!.numberedFixes;
}

describe('a converging code review', () => {
  it('the switch off changes no request, no verdict and no handover', async () => {
    const absent = await reviewedWith({});
    const off = await reviewedWith({ on: false });
    const on = await reviewedWith({ on: true });
    expect(absent.requests).toEqual(off.requests);
    expect(off.requests[0]!.reReview).toEqual({
      fixBaseSha: HEADS[0],
      priorFindings: [{ findingId: PRIOR.findingId, severity: 'major', filePath: 'src/a.ts', line: 11, summary: PRIOR.summary }],
    });
    // The flag is the one difference of the request.
    expect(on.requests).toEqual([{ ...off.requests[0], reReview: { ...off.requests[0]!.reReview, converging: true } }]);
    for (const harness of [absent, off]) {
      expect(await harness.verdict()).toEqual(FAILED);
      expect(harness.recorded).toEqual([]);
    }
    const handover = await handoverOf(off);
    expect(handover.join('\n')).toContain('the retry has no upper bound');
    expect(await handoverOf(absent)).toEqual(handover);
  });

  it('the switch off reads no changed lines', async () => {
    let reads = 0;
    const artifacts = {
      readChangedLineRanges: async () => {
        reads += 1;
        return null;
      },
    };
    await reviewedWith({ on: false, artifacts });
    await reviewedWith({ artifacts });
    expect(reads).toBe(0);
    await reviewedWith({ on: true, artifacts });
    expect(reads).toBe(1);
  });

  it('an eligible round passes when only findings kept for later are new', async () => {
    const harness = await reviewedWith({ on: true });
    expect(harness.requests[0]!.reReview?.converging).toBe(true);
    expect(await harness.verdict()).toEqual(KEPT);
    expect(harness.recorded).toEqual([followUpOf(TAGGED.findingId)]);
  });

  it('a blocker on an earlier line still fails the round', async () => {
    const blocker = finding({ severity: 'blocker', summary: 'the guard is not checked', line: 30 });
    const harness = await reviewedWith({ on: true }, { findings: [RESOLVED, TAGGED, blocker] });
    expect(await harness.verdict()).toEqual(FAILED);
    expect(harness.recorded).toEqual([]);
    // The fix round gets both, the tagged one too.
    const handover = (await handoverOf(harness)).join('\n');
    expect(handover).toContain('the guard is not checked');
    expect(handover).toContain('the retry has no upper bound');
  });

  it('a major that does not qualify still fails the round', async () => {
    for (const blocking of [
      finding({ summary: 'the retry has no upper bound' }),
      finding({ line: 13 }),
      finding({ summary: '[earlier:test] a write is lost' }),
      finding({ summary: '[unresolved] rcpt-prior:f-1 still there' }),
      UNTAGGED_ELSEWHERE,
    ]) {
      const harness = await reviewedWith({ on: true }, { findings: [RESOLVED, TAGGED, blocking] });
      expect(await harness.verdict()).toEqual(FAILED);
      expect(harness.recorded).toEqual([]);
    }
  });

  it('an earlier finding without an answer is never a pass', async () => {
    const silent = await reviewedWith({ on: true }, { findings: [] });
    expect(await silent.verdict()).toEqual([['review-unknown', 'prior-verdict-missing']]);
    const tagged = await reviewedWith({ on: true }, { findings: [TAGGED] });
    expect(await tagged.verdict()).toEqual(FAILED);
    expect([...silent.recorded, ...tagged.recorded]).toEqual([]);
  });

  it('blocks every major on a retry key when more than three follow-ups are tagged', async () => {
    // Three tagged majors may wait for a later round.
    const three = await reviewedWith({ on: true }, { findings: [] });
    expect(await three.verdict()).toEqual([['review-unknown', 'prior-verdict-missing']]);
    three.fakes.findings = [RESOLVED, TAGGED_ONE, TAGGED_TWO, TAGGED_THREE];
    expect(await three.advance()).toMatchObject({
      outcome: 'acted',
      step: 'code-review',
      key: keyOf('code-review', 1, HEADS[1], 1),
      reasonCode: 'review-passed',
      detail: 'follow-up-findings',
    });
    expect(await three.verdict(1)).toEqual(KEPT);
    expect(three.recorded).toEqual([followUpOf(TAGGED_ONE.findingId, TAGGED_TWO.findingId, TAGGED_THREE.findingId)]);

    // A fourth one blocks them all: nothing is kept for later.
    const four = await reviewedWith({ on: true }, { findings: [] });
    expect(await four.verdict()).toEqual([['review-unknown', 'prior-verdict-missing']]);
    four.fakes.findings = [RESOLVED, TAGGED_ONE, TAGGED_TWO, TAGGED_THREE, TAGGED_FOUR];
    expect(await four.advance()).toMatchObject({
      outcome: 'acted',
      step: 'code-review',
      key: keyOf('code-review', 1, HEADS[1], 1),
      reasonCode: 'review-failed',
    });
    expect(await four.verdict(1)).toEqual(FAILED);
    expect(four.recorded).toEqual([]);
    const handover = (await handoverOf(four)).join('\n');
    for (const finding of [TAGGED_ONE, TAGGED_TWO, TAGGED_THREE, TAGGED_FOUR]) {
      expect(handover).toContain(finding.summary);
    }
  });

  it('judges a run without a complete first round as today', async () => {
    await expectAsToday({ briefCheck: false });
  });

  it('judges a tier 1 run as today', async () => {
    await expectAsToday({ tier: 1 });
  });

  it('judges a review without readable changed lines as today', async () => {
    for (const readChangedLineRanges of [async () => null, async () => [], throwing, undefined]) {
      await expectAsToday({ artifacts: { readChangedLineRanges } });
    }
  });

  it('judges a review of a head that is not a 40-character commit id as today', async () => {
    const long = 'e'.repeat(64);
    await expectAsToday({ heads: [HEADS[0], long] });
    await expectAsToday({ heads: [long, HEADS[1]] });
  });

  it('judges a review by another reviewer as today', async () => {
    await expectAsToday({ requestedModel: OTHER_MODEL });
  });

  it('a review of the earlier head that this run did not ask for makes no reviewer eligible', async () => {
    await expectAsToday({ requestedModel: OTHER_MODEL, foreignReviewBy: OTHER_MODEL });
    // It takes nothing from the reviewer that this run did ask.
    const own = await reviewedWith({ on: true, foreignReviewBy: OTHER_MODEL });
    expect(await own.verdict()).toEqual(KEPT);
  });

  it('a receipt by another model than requested is judged as today', async () => {
    const tagged = await reviewedWith({ on: true }, { receiptModel: OTHER_MODEL });
    expect(tagged.requests[0]!.reReview?.converging).toBe(true);
    expect(await tagged.verdict()).toEqual(FAILED);
    expect(tagged.recorded).toEqual([]);
    const elsewhere = await reviewedWith({ on: true }, { receiptModel: OTHER_MODEL, findings: [RESOLVED, UNTAGGED_ELSEWHERE] });
    expect(await elsewhere.verdict()).toEqual(KEPT);
    // The eligible model answers for one that is not: the request did not ask for the rule, so the rule is not used.
    await expectAsToday({ requestedModel: OTHER_MODEL }, { receiptModel: MODEL });
    // The same through the reconcile, which reads the asked model from the seat of the key.
    for (const [requestedModel, receiptModel] of [[MODEL, OTHER_MODEL], [OTHER_MODEL, MODEL]]) {
      const detached = await reviewedWith({ on: true, detached: true, requestedModel }, { receiptModel });
      await detached.finishJob();
      await detached.advance();
      expect(await detached.verdict()).toEqual(FAILED);
      expect(detached.recorded).toEqual([]);
    }
  });

  it('a finding kept for later must cite an existing line', async () => {
    // 39 lines: the citation check of the step asks for one fresh review first, when it can discard the receipt; here it cannot.
    for (const readFileLineCount of [async () => 39, async () => null, throwing, undefined]) {
      const harness = await reviewedWith({ on: true, artifacts: { readFileLineCount } });
      expect(await harness.verdict()).toEqual(FAILED);
      expect(harness.recorded).toEqual([]);
    }
    const reads: string[] = [];
    const last = await reviewedWith({
      on: true,
      artifacts: {
        readFileLineCount: async (_worktree, head, path) => {
          reads.push(`${path}@${head}`);
          return 40;
        },
      },
    });
    expect(await last.verdict()).toEqual(KEPT);
    expect(reads).toContain(`src/a.ts@${HEADS[1]}`);
  });

  it('keeps a finding blocking when it cannot be recorded', async () => {
    for (const record of [async () => ({ outcome: 'refused' as const }), throwing]) {
      const harness = await reviewedWith({ on: true }, { record });
      expect(harness.recorded).toEqual([followUpOf(TAGGED.findingId)]);
      expect(await harness.verdict()).toEqual(FAILED);
      expect((await handoverOf(harness)).join('\n')).toContain('the retry has no upper bound');
    }
  });

  it('a finding kept for later is asked about again in the next round', async () => {
    // The real evidence store: the receipt of round 1 and the follow-up it records are read back from it.
    const harness = await harnessOf({ on: true, realStore: true });
    await harness.advance();
    expect(await harness.verdict()).toEqual(KEPT);
    expect(harness.recorded).toEqual([followUpOf(TAGGED.findingId)]);
    const receipt = await harness.receipts.findReviewReceipt({
      attemptId: attemptId(1), requestId: harness.requests[0]!.requestId, candidateHeadSha: HEADS[1],
    });
    expect(receipt).toMatchObject({
      outcome: 'found',
      receipt: expect.objectContaining({ clearedByScope: true, followUpFindingIds: [TAGGED.findingId] }),
    });
    const assessment = (await harness.assessments.findAssessmentById(assessmentIdForAttempt(attemptId(1))))!;
    const kept = assessment.reviewReceipts.flatMap((stored) => stored.findings)
      .find((finding) => finding.findingId === TAGGED.findingId)!;
    expect(kept).toMatchObject({
      state: 'out-of-scope',
      dispositionEvidenceRef: 'followup:' + HEADS[1].slice(0, 12),
    });

    // The run collects another head and asks again.
    const third = attemptOf(2, HEADS[2], MODEL);
    harness.attempts.push(third);
    await harness.attemptRepo.saveAttempt(third);
    const record = (await harness.runRepo.get(RUN_ID))!;
    const saved = await harness.runRepo.save(
      { ...record, round: 2, attemptIds: [...record.attemptIds, third.id], revision: record.revision + 1 },
      { holderId: HOLDER, fence: 1, nowIso: LATER },
    );
    expect(saved.outcome).toBe('saved');
    expect((await harness.runJournal.append(laneRunConductEntry(harness.newUlid(), RUN_ID, 'code-review', LATER))).outcome).toBe('appended');
    harness.fakes.findings = [];
    await harness.advance();
    expect(harness.requests[1]!.reReview).toMatchObject({
      fixBaseSha: HEADS[1],
      priorFindings: [{ findingId: TAGGED.findingId, summary: TAGGED.summary }],
      converging: true,
    });
    // It got no answer, so the review is no pass.
    expect(await harness.verdictAt(2)).toEqual([['review-unknown', 'prior-verdict-missing']]);
  });

  it('a reconciled review gets the same verdict as a live one', async () => {
    const blocker = finding({ severity: 'blocker', summary: 'the guard is not checked' });
    for (const [findings, expected] of [[[RESOLVED, TAGGED], KEPT], [[RESOLVED, TAGGED, blocker], FAILED]] as const) {
      const live = await reviewedWith({ on: true }, { findings });
      // The process stops after the receipt and the follow-ups are stored and before the result is journalled.
      const stopped = await harnessOf({ on: true });
      Object.assign(stopped.fakes, { findings, stopBeforeResult: true });
      await stopped.advance().catch(() => undefined);
      expect(await stopped.verdict()).toEqual([]);
      expect(stopped.recorded).toEqual(live.recorded);
      stopped.fakes.stopBeforeResult = false;
      await stopped.advance();
      expect(stopped.requests).toHaveLength(1);
      expect(await stopped.verdict()).toEqual(expected);
      expect(await live.verdict()).toEqual(expected);
      // The same follow-ups are recorded once more, which the store takes as a repeat.
      expect(stopped.recorded).toEqual([...live.recorded, ...live.recorded]);
    }
  });

  it('a detached review that recorded follow-ups reconciles to the same pass', async () => {
    const harness = await reviewedWith({ on: true, detached: true });
    expect(harness.requests[0]!.reReview?.converging).toBe(true);
    expect(await harness.verdict()).toEqual([]);
    await harness.finishJob();
    harness.fakes.stopBeforeResult = true;
    await harness.advance().catch(() => undefined);
    expect(harness.recorded).toEqual([followUpOf(TAGGED.findingId)]);
    expect(await harness.verdict()).toEqual([]);
    harness.fakes.stopBeforeResult = false;
    await harness.advance();
    expect(await harness.verdict()).toEqual(KEPT);
    expect(harness.recorded).toEqual([followUpOf(TAGGED.findingId), followUpOf(TAGGED.findingId)]);
    expect(harness.requests).toHaveLength(1);
  });

  it('reconciles under the ordinary re-review rule when convergingReviews is turned off before reconcile', async () => {
    const cases: readonly {
      readonly findings: readonly ReviewRequestFinding[];
      readonly expected: readonly (readonly (string | null)[])[];
      readonly recorded: readonly RecordOutOfScopeRequest[];
    }[] = [
      { findings: [RESOLVED, TAGGED], expected: FAILED, recorded: [] },
      {
        findings: [RESOLVED, UNTAGGED_ELSEWHERE],
        expected: KEPT,
        recorded: [followUpOf(UNTAGGED_ELSEWHERE.findingId)],
      },
    ];
    for (const { findings, expected, recorded } of cases) {
      const harness = await reviewedWith({ on: true, detached: true }, { findings });
      expect(harness.requests[0]!.reReview?.converging).toBe(true);
      expect(await harness.verdict()).toEqual([]);
      await harness.finishJob();
      // The switch is off when the receipt is reconciled, so the ordinary rule judges it.
      await harness.advance({ on: false });
      expect(harness.requests).toHaveLength(1);
      expect(await harness.verdict()).toEqual(expected);
      expect(harness.recorded).toEqual(recorded);
    }
  });

  it('a pre-merge request never carries a re-review', async () => {
    const harness = await reviewedWith({ on: true, state: 'awaiting-premerge' });
    expect(harness.requests.map(({ kind }) => kind)).toEqual(['pre-merge']);
    expect(harness.requests[0]).not.toHaveProperty('reReview');
    expect(harness.recorded).toEqual([]);
  });
});
