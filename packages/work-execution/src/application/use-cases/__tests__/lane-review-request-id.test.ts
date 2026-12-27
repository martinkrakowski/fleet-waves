import { createHash } from 'node:crypto';
import {
  EvidenceAssessmentRepositoryAdapter,
  OpenEvidenceAssessmentUseCase,
  RequestIndependentReviewUseCase,
  type EvidenceArchivePort,
  type IndependentReviewPort,
  type RunIndependentReviewRequest,
  type RunIndependentReviewResult,
} from '@fleet/evidence-and-acceptance';
import { describe, expect, it } from 'vitest';

import type { AttemptRecord, WorkOrderRecord } from '../../../domain/execution-records.js';
import { LaneRun } from '../../../domain/entities/LaneRun.js';
import { buildLaneRunStepKey } from '../../../domain/lane-run-keys.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { laneRunIntentEntry, laneRunResultEntry } from '../../../domain/lane-run-step-facts.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { ReviewAssessmentAdapter } from '../../../infrastructure/adapters/ReviewAssessmentAdapter.adapter.js';
import { ReviewRequestAdapter } from '../../../infrastructure/adapters/ReviewRequestAdapter.adapter.js';
import type { AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';
import type { AdvanceLaneRunRequest } from '../../ports/in/AdvanceLaneRunPort.in-port.js';
import type { ReviewJob, ReviewJobPort } from '../../ports/out/ReviewJobPort.out-port.js';
import { performReview } from '../advance-lane-run/review-fix.js';
import type { AdvanceStepContext, GatheredLaneRunFacts } from '../advance-lane-run/step-context.js';
import { simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const ATTEMPT = 'attempt-example-1';
const ATTEMPT_2 = 'attempt-example-2';
const NOW = '2026-10-27T10:00:00.000Z';
const HEAD_A = 'a'.repeat(40);
const HEAD_B = 'b'.repeat(40);
const POLICY = 'policy-example-1';
const IMPLEMENTER = 'implementer-model-1';
const REVIEWER = 'reviewer-model-1';
const REVIEWER_2 = 'reviewer-model-2';
const PROSE = '# brief\n';
const MANIFEST = JSON.stringify({ acceptanceChecks: ['check-1'] });
const BRIEF_CONTENT = PROSE + '\n' + MANIFEST;

const WORK_ORDER: WorkOrderRecord = {
  id: 'wo-example-1',
  projectId: 'project-example-1',
  taskId: 'task-example-1',
  laneId: 'lane-example-1',
  repository: 'example/repo',
  baseCommit: 'c'.repeat(40),
  ownedPaths: [],
  policyRevision: POLICY,
  prerequisiteWorkOrderIds: [],
  state: 'reviewing',
  revision: 1,
  createdAtIso: NOW,
  updatedAtIso: NOW,
};

const RUNNER = {
  kind: 'opencode' as const,
  remotePort: 4166,
  host: 'lane-alias-example',
  hostName: 'lane-host-example',
  agent: null,
  model: null,
  variant: null,
};

function sha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function stepKey(head: string, retry: number | null = null): string {
  const built = buildLaneRunStepKey({
    runId: RUN_ID,
    round: 0,
    step: 'code-review',
    seatIndex: 0,
    attemptOrdinal: null,
    head12: head.slice(0, 12),
    retry,
  });
  if (!built.ok) {
    throw new Error('fixture must build a review key');
  }
  return built.key;
}

interface InlineIdOptions {
  readonly attemptId?: string;
  readonly head?: string;
  readonly reviewerModel?: string;
}

function expectedInlineId(n: number, options: InlineIdOptions = {}): string {
  const head = options.head ?? HEAD_A;
  const content = [
    'lane-review',
    RUN_ID,
    options.attemptId ?? ATTEMPT,
    '0',
    'code-review',
    '0',
    head.slice(0, 12),
    options.reviewerModel ?? REVIEWER,
    POLICY,
    String(n),
  ].join('|');
  return 'review-' + sha256(content).slice(0, 26).toUpperCase();
}

interface HarnessOptions extends InlineIdOptions {
  /** Undefined uses SHA-256; null omits the digest function. */
  readonly computeDigest?: ((content: string) => string) | null;
  readonly detached?: boolean;
  readonly reviewJobs?: ReviewJobPort;
}

interface RunOptions extends InlineIdOptions {
  readonly retry?: number | null;
}

async function makeHarness(options: HarnessOptions = {}) {
  const computeDigest = options.computeDigest === undefined ? sha256 : options.computeDigest;
  const briefDigest = computeDigest === null ? simpleDeterministicHexDigest(BRIEF_CONTENT) : computeDigest(BRIEF_CONTENT);
  const journal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const assessments = new EvidenceAssessmentRepositoryAdapter();
  const open = new OpenEvidenceAssessmentUseCase({ repo: assessments });
  const reviewCalls: RunIndependentReviewRequest[] = [];
  const reviewer: IndependentReviewPort = {
    async runIndependentReview(request): Promise<RunIndependentReviewResult> {
      reviewCalls.push(request);
      return {
        outcome: 'completed',
        readOnlyVerified: true,
        result: 'pass',
        findings: [],
        rawOutput: 'clean review',
        completedAtIso: NOW,
      };
    },
  };
  const archive: EvidenceArchivePort = {
    async archiveEvidence(request) {
      return { evidenceRef: 'evidence://example/' + request.artifactId, digest: 'archive-digest' };
    },
    async readArchivedEvidence() {
      return 'content';
    },
  };
  const useCase = new RequestIndependentReviewUseCase({ repo: assessments, reviewer, archive });
  const adapter = new ReviewRequestAdapter({
    requestIndependentReview: useCase.requestIndependentReview.bind(useCase),
  });
  const reviewAssessment = new ReviewAssessmentAdapter({
    openEvidenceAssessment: (request) => open.openEvidenceAssessment(request),
  });
  const ulidCalls: string[] = [];
  const newUlid = (): string => {
    const id = '01JB00000000000000000000' + String(ulidCalls.length).padStart(2, '0');
    ulidCalls.push(id);
    return id;
  };
  const deps = {
    runJournal: journal,
    reviewRequest: adapter,
    reviewAssessment,
    workOrderRepo: { findWorkOrderById: async () => WORK_ORDER },
    artifactPort: {
      readBriefManifest: async () => MANIFEST,
      readBriefFile: async () => PROSE,
    },
    ...(computeDigest === null ? {} : { computeDigest }),
    newUlid,
    sameModelFamily: (left: string, right: string) => left === right,
    ...(options.detached === true ? { detachedReviews: true, reviewJobs: options.reviewJobs } : {}),
  } as unknown as AdvanceLaneRunDependencies;
  const ctx: AdvanceStepContext = { deps };

  function recordFor(): LaneRunRecord {
    const created = LaneRun.create({
      version: 1,
      runId: RUN_ID,
      workOrderId: WORK_ORDER.id,
      tier: 2,
      seatPlanRef: 'a'.repeat(64),
      cursors: { 'first-pass': 0, fix: null, review: null },
      round: 0,
      attemptIds: [options.attemptId ?? ATTEMPT],
      prNumber: null,
      parked: null,
      parkCount: 0,
      lease: null,
      revision: 1,
      runPolicyRevision: POLICY,
    });
    if (!created.success) {
      throw new Error('fixture run record is invalid');
    }
    return created.value.toRecord();
  }

  function attemptFor(runOptions: RunOptions): AttemptRecord {
    const reviewerModel = runOptions.reviewerModel ?? options.reviewerModel ?? REVIEWER;
    const head = runOptions.head ?? options.head ?? HEAD_A;
    return {
      id: runOptions.attemptId ?? options.attemptId ?? ATTEMPT,
      workOrderId: WORK_ORDER.id,
      kind: 'initial',
      fixNumber: 0,
      priorAttemptId: null,
      worktreePath: '/tmp/opencode/wo-example-1/wt-example-1',
      baseCommit: 'c'.repeat(40),
      state: 'collected',
      outcome: null,
      briefDigest,
      briefPackagePath: '.lane/brief-package',
      sessionId: null,
      completionReceipt: null,
      artifacts: { headCommit: head, commitsSinceBase: [head], collectedArtifactPaths: [], notes: 'present' },
      runner: RUNNER,
      seatPlan: {
        version: 1,
        'first-pass': [{ id: 'fp-1', model: IMPLEMENTER, tool: 'opencode' }],
        fix: [{ id: 'fx-1', model: 'fix-model-1', tool: 'opencode' }],
        review: [
          { id: 'rev-1', model: reviewerModel, tool: 'opencode' },
          { id: 'rev-2', model: 'reviewer-model-spare', tool: 'opencode' },
        ],
      },
      seatSelection: {
        role: 'first-pass',
        seatIndex: 0,
        seatId: 'fp-1',
        model: IMPLEMENTER,
        tool: 'opencode',
        variant: null,
        agent: null,
      },
      stopReason: 'none',
      createdAtIso: NOW,
      updatedAtIso: NOW,
    };
  }

  async function run(runOptions: RunOptions = {}) {
    const runHead = runOptions.head ?? options.head ?? HEAD_A;
    const latest = attemptFor(runOptions);
    const record = recordFor();
    const gathered: GatheredLaneRunFacts = {
      facts: { state: 'code-review' } as never,
      deadlineUnknown: false,
      latestAttempt: latest,
      attemptRecords: [latest],
    };
    const decision = {
      kind: 'act' as const,
      step: 'code-review' as const,
      key: stepKey(runHead, runOptions.retry ?? null),
      round: 0,
      seatIndex: 0,
      head12: runHead.slice(0, 12),
      retry: runOptions.retry ?? null,
    };
    const request: AdvanceLaneRunRequest = {
      runId: RUN_ID,
      lease: { holderId: 'driver', fence: 1 },
      halted: false,
      nowIso: NOW,
    };
    return performReview(ctx, record, gathered, decision, request);
  }

  return { run, journal, newUlid, reviewCalls, ulidCalls };
}

async function lastIntentMintedId(journal: LaneRunJournalAdapter): Promise<string | null> {
  const entries = await journal.listForRun(RUN_ID);
  const intent = entries.filter((entry) => entry.kind === 'intent').at(-1);
  return intent?.mintedId ?? null;
}

async function seedReview(
  harness: Awaited<ReturnType<typeof makeHarness>>,
  key: string,
  mintedId: string,
  result: { readonly outcome: 'completed' | 'refused'; readonly reasonCode: string } | null,
): Promise<void> {
  const intent = laneRunIntentEntry(harness.newUlid(), RUN_ID, key, mintedId, NOW);
  expect((await harness.journal.append(intent)).outcome).toBe('appended');
  if (result !== null) {
    const entry = laneRunResultEntry(
      harness.newUlid(),
      RUN_ID,
      key,
      result.outcome,
      result.reasonCode as never,
      NOW,
    );
    expect((await harness.journal.append(entry)).outcome).toBe('appended');
  }
}

describe('inline review request id', () => {
  it('replays a passing receipt after a review-retry resume without calling the reviewer', async () => {
    const harness = await makeHarness();
    const first = await harness.run();
    expect(first).toMatchObject({
      outcome: 'acted',
      step: 'code-review',
      result: 'completed',
      reasonCode: 'review-passed',
    });
    expect(await lastIntentMintedId(harness.journal)).toBe(expectedInlineId(0));
    expect(harness.reviewCalls).toHaveLength(1);

    const resumed = await harness.run();
    expect(resumed).toMatchObject({
      outcome: 'acted',
      step: 'code-review',
      result: 'completed',
      reasonCode: 'review-passed',
    });
    const entries = await harness.journal.listForRun(RUN_ID);
    const intents = entries.filter((entry) => entry.kind === 'intent');
    expect(intents).toHaveLength(2);
    expect(intents[0]!.key).toBe(stepKey(HEAD_A));
    expect(intents[1]!.key).toBe(stepKey(HEAD_A, 1));
    expect(intents[1]!.mintedId).toBe(expectedInlineId(0));
    expect(harness.reviewCalls).toHaveLength(1);
  });

  it('calls the reviewer again after each non-passing result', async () => {
    const nonPassing = [
      { outcome: 'completed' as const, reasonCode: 'seat-busy' },
      { outcome: 'completed' as const, reasonCode: 'review-unknown' },
      { outcome: 'completed' as const, reasonCode: 'review-failed' },
      { outcome: 'completed' as const, reasonCode: 'review-superseded' },
      { outcome: 'refused' as const, reasonCode: 'review-refused' },
      { outcome: 'completed' as const, reasonCode: 'review-no-receipt' },
    ];
    for (const result of nonPassing) {
      const harness = await makeHarness();
      await seedReview(harness, stepKey(HEAD_A), expectedInlineId(0), result);

      const reviewed = await harness.run();
      expect(reviewed).toMatchObject({ outcome: 'acted', result: 'completed', reasonCode: 'review-passed' });
      expect(await lastIntentMintedId(harness.journal)).toBe(expectedInlineId(1));
      expect(expectedInlineId(1)).not.toBe(expectedInlineId(0));
      expect(harness.reviewCalls).toHaveLength(1);
    }

    const pending = await makeHarness();
    await seedReview(pending, stepKey(HEAD_A), expectedInlineId(0), null);
    const reviewed = await pending.run({ retry: 1 });
    expect(reviewed).toMatchObject({ outcome: 'acted', result: 'completed', reasonCode: 'review-passed' });
    expect(await lastIntentMintedId(pending.journal)).toBe(expectedInlineId(1));
    expect(pending.reviewCalls).toHaveLength(1);
  });

  it('gives another attempt, reviewer or head its own id', async () => {
    const base = await makeHarness();
    expect(await base.run()).toMatchObject({ outcome: 'acted', result: 'completed', reasonCode: 'review-passed' });
    const baseId = await lastIntentMintedId(base.journal);
    expect(baseId).toBe(expectedInlineId(0));

    const otherAttempt = await makeHarness({ attemptId: ATTEMPT_2 });
    expect(await otherAttempt.run()).toMatchObject({ outcome: 'acted', result: 'completed', reasonCode: 'review-passed' });
    const attemptId = await lastIntentMintedId(otherAttempt.journal);
    expect(attemptId).toBe(expectedInlineId(0, { attemptId: ATTEMPT_2 }));
    expect(attemptId).not.toBe(baseId);

    const otherReviewer = await base.run({ reviewerModel: REVIEWER_2 });
    expect(otherReviewer).toMatchObject({ outcome: 'acted', result: 'completed', reasonCode: 'review-passed' });
    expect(otherReviewer).not.toMatchObject({ outcome: 'refused', reason: 'request-id-reused' });
    const reviewerId = await lastIntentMintedId(base.journal);
    expect(reviewerId).toBe(expectedInlineId(0, { reviewerModel: REVIEWER_2 }));
    expect(reviewerId).not.toBe(baseId);
    expect(base.reviewCalls).toHaveLength(2);

    const otherHead = await makeHarness({ head: HEAD_B });
    expect(await otherHead.run()).toMatchObject({ outcome: 'acted', result: 'completed', reasonCode: 'review-passed' });
    const headId = await lastIntentMintedId(otherHead.journal);
    expect(headId).toBe(expectedInlineId(0, { head: HEAD_B }));
    expect(headId).not.toBe(baseId);
  });

  it('falls back to a random id without a digest', async () => {
    const absent = await makeHarness({ computeDigest: null });
    expect(await absent.run()).toMatchObject({ outcome: 'acted', result: 'completed', reasonCode: 'review-passed' });
    expect(await lastIntentMintedId(absent.journal)).toBe('review-' + absent.ulidCalls[0]);

    const malformed = await makeHarness({ computeDigest: () => 'not-a-digest' });
    expect(await malformed.run()).toMatchObject({ outcome: 'acted', result: 'completed', reasonCode: 'review-passed' });
    expect(await lastIntentMintedId(malformed.journal)).toBe('review-' + malformed.ulidCalls[0]);
  });

  it('keeps the detached request id as it was', async () => {
    const started: ReviewJob[] = [];
    const reviewJobs: ReviewJobPort = {
      reserve: async () => ({ outcome: 'reserved' }),
      start: async (job) => {
        started.push(job);
        return { outcome: 'started', startedAtSec: 1, deadlineSec: 2 };
      },
      status: async () => ({ state: 'running', startedAtSec: 1, deadlineSec: 2 }),
    };
    const harness = await makeHarness({ detached: true, reviewJobs });

    expect(await harness.run()).toEqual({ outcome: 'waiting', reason: 'review-pending' });
    const expected = 'review-' + sha256(stepKey(HEAD_A)).slice(0, 26).toUpperCase();
    expect(started).toHaveLength(1);
    expect(started[0]!.requestId).toBe(expected);
    expect(started[0]!.request.requestId).toBe(expected);
    expect(expected).not.toBe(expectedInlineId(0));
    expect(harness.reviewCalls).toHaveLength(0);
  });
});
