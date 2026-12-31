/**
 * `policy.conductor.detachedReviews`: a review started as a detached job and closed by a later pass from its
 * recorded receipt. The real use case runs over in-memory stores; only the review port and the job port are
 * fakes. A second harness with the switch off shows what the inline path does with the same outcome.
 */

import { describe, expect, it } from 'vitest';

import type { AttemptRecord } from '../../../../domain/execution-records.js';
import { LaneRun } from '../../../../domain/entities/LaneRun.js';
import { buildLaneRunStepKey, laneRunStopForceKey, laneRunStopKey } from '../../../../domain/lane-run-keys.js';
import { REVIEW_TRANSPORT_BUSY_MAX_BACKOFF_MS, reviewTransportBusyBackoffMs } from '../../../../domain/lane-run-decider.js';
import { decideStoredReviewOutcome } from '../../../../domain/stored-review-outcome.js';
import { LANE_RUN_REVIEW_GENERATION_KEY_BUDGET } from '../../../../domain/lane-run-review-facts.js';
import { laneRunConductEntry, laneRunIntentEntry, laneRunResultEntry } from '../../../../domain/lane-run-step-facts.js';
import type { LaneRunStateValue } from '../../../../domain/value-objects/LaneRunState.vo.js';
import { AttemptRepositoryAdapter } from '../../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { sha256HexDigest } from '../../../../infrastructure/adapters/AttemptArtifactAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import {
  REVIEW_JOB_DEADLINE_MAX_SECONDS,
  REVIEW_JOB_REQUEST_ID_PATTERN,
  type ReviewJob,
  type ReviewJobExit,
  type ReviewJobReserveRequest,
  type ReviewJobReserveResult,
  type ReviewJobStartResult,
  type ReviewJobStatusResult,
} from '../../../ports/out/ReviewJobPort.out-port.js';
import type {
  FindReviewReceiptRequest,
  FindReviewReceiptResult,
  RecordOutOfScopeRequest,
  ReviewRequest,
  ReviewRequestFinding,
  ReviewRequestResult,
} from '../../../ports/out/ReviewRequestPort.out-port.js';
import type { SessionStartGate } from '../../../ports/in/AdvanceLaneRunPort.in-port.js';
import { AdvanceLaneRunUseCase, type AdvanceLaneRunDependencies } from '../../AdvanceLaneRunUseCase.use-case.js';
import { MAX_READ_RECEIPT_FINDINGS } from '../review-fix.js';
import { SessionStartSpacing } from '../session-start-gate.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-10-27T10:00:00.000Z';
const LATER = '2026-10-27T10:01:00.000Z';
const HOLDER = 'driver';
const HEAD_A = 'a'.repeat(40);
const HEAD_B = 'b'.repeat(40);
const BASE = 'd'.repeat(40);
const PROSE = '# brief\n';
const MANIFEST = JSON.stringify({ acceptanceChecks: ['check-1'] });
const TIMES = { startedAtSec: 1, deadlineSec: 1 + REVIEW_JOB_DEADLINE_MAX_SECONDS };

const at = (seconds: number): string => new Date(Date.parse(NOW) + seconds * 1000).toISOString();

type ReviewStep = 'brief-check' | 'code-review' | 'pre-merge';

function keyOf(step: ReviewStep | 'accept' | 'gate', options: { round?: number; seatIndex?: number; head?: string; retry?: number } = {}): string {
  const built = buildLaneRunStepKey({
    runId: RUN_ID,
    round: options.round ?? 0,
    step,
    seatIndex: options.seatIndex ?? 0,
    attemptOrdinal: null,
    head12: (options.head ?? HEAD_A).slice(0, 12),
    retry: options.retry ?? null,
  });
  if (!built.ok) {
    throw new Error('fixture must build a key');
  }
  return built.key;
}

function attemptAt(id: string, head: string): AttemptRecord {
  const first = id === 'attempt-1';
  return {
    id,
    workOrderId: 'wo-1',
    kind: first ? 'initial' : 'fix',
    fixNumber: first ? 0 : 1,
    priorAttemptId: first ? null : 'attempt-1',
    worktreePath: '/tmp/opencode/wo-1/wt-1',
    baseCommit: BASE,
    state: 'collected',
    outcome: null,
    briefDigest: sha256HexDigest(`${PROSE}\n${MANIFEST}`),
    briefPackagePath: '.lane/brief-package',
    sessionId: null,
    completionReceipt: {
      attemptId: id,
      sessionId: 'session-1',
      endedAtIso: NOW,
      authoritative: true,
      exitStatus: 0,
      stoppedByRequest: false,
    },
    artifacts: { headCommit: head, commitsSinceBase: [head], collectedArtifactPaths: [], notes: 'present' },
    runner: { kind: 'opencode', remotePort: 4166, host: 'lane-alias', hostName: 'lane-host', agent: null, model: null, variant: null },
    seatPlan: {
      version: 1,
      'first-pass': [{ id: 'fp-1', model: 'model-1', tool: 'opencode' }],
      fix: [{ id: 'fx-1', model: 'model-1', tool: 'opencode' }],
      review: [
        { id: 'rev-1', model: 'review-model-1', tool: 'opencode' },
        { id: 'rev-2', model: 'review-model-2', tool: 'opencode' },
      ],
    },
    seatSelection: { role: 'first-pass', seatIndex: 0, seatId: 'fp-1', model: 'model-1', tool: 'opencode', variant: null, agent: null },
    stopReason: 'none',
    createdAtIso: NOW,
    updatedAtIso: NOW,
  };
}

type Verdict = 'passed' | 'failed' | 'unknown';

interface HarnessOptions {
  readonly state?: LaneRunStateValue;
  /** `policy.conductor.detachedReviews`; the job port is wired unless `jobs` is false. */
  readonly detached?: boolean;
  readonly jobs?: boolean;
  /** Round 1: attempt 1 at head A had a failed code review with this many findings; the fix is at head B. */
  readonly priorFindings?: number;
  /** Minutes of an unreachable reviewer before the run parks; the default window when absent. */
  readonly windowMinutes?: number;
  /** `policy.conductor.codeReviewBesideBriefCheck`. */
  readonly beside?: boolean;
  /** The tools of the two review seats; `opencode` for both when absent. */
  readonly reviewTools?: readonly [string, string];
}

async function harnessOf(options: HarnessOptions = {}) {
  const round = options.priorFindings === undefined ? 0 : 1;
  const { reviewTools } = options;
  const attempts = (round === 0 ? [attemptAt('attempt-1', HEAD_A)] : [attemptAt('attempt-1', HEAD_A), attemptAt('attempt-2', HEAD_B)])
    .map((attempt): AttemptRecord => reviewTools === undefined ? attempt : {
      ...attempt,
      seatPlan: { ...attempt.seatPlan!, review: attempt.seatPlan!.review.map((seat, index) => ({ ...seat, tool: reviewTools[index]! })) },
    });
  const head = round === 0 ? HEAD_A : HEAD_B;
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attemptRepo = new AttemptRepositoryAdapter();
  let minted = 0;
  const newUlid = (): string => `01JB00000000000000000000${String(minted++).padStart(2, '0')}`;
  const created = LaneRun.create({
    version: 1,
    runId: RUN_ID,
    workOrderId: 'wo-1',
    tier: 2,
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
  await runRepo.acquireLease(RUN_ID, { holderId: HOLDER, observedFence: 0, leaseUntilIso: at(9 * 60), nowIso: NOW });
  for (const attempt of attempts) {
    await attemptRepo.saveAttempt(attempt);
  }
  const journal = async (entry: Parameters<typeof runJournal.append>[0]): Promise<void> => {
    expect((await runJournal.append(entry)).outcome).toBe('appended');
  };
  const inline: ReviewRequest[] = [];
  const started: ReviewJob[] = [];
  const statusReads: string[] = [];
  const reserved: ReviewJobReserveRequest[] = [];
  const assessed: string[] = [];
  const outOfScope: RecordOutOfScopeRequest[] = [];
  const fakes = {
    reserve: async (): Promise<ReviewJobReserveResult> => ({ outcome: 'reserved' }),
    start: async (_job: ReviewJob): Promise<ReviewJobStartResult> => ({ outcome: 'started', ...TIMES }),
    status: async (_requestId: string): Promise<ReviewJobStatusResult> => ({ state: 'running', ...TIMES }),
    /** Each receipt read takes the next answer; the last one stays. */
    receipts: [async () => ({ outcome: 'not-found' })] as ((request: FindReviewReceiptRequest) => Promise<FindReviewReceiptResult>)[],
    review: async (_request: ReviewRequest): Promise<ReviewRequestResult> => ({ outcome: 'unknown', reason: 'delegate-failed' }),
  };
  const deps: AdvanceLaneRunDependencies = {
    runRepo,
    runJournal,
    attemptRepo,
    executionJournal: new ExecutionJournalAdapter(),
    artifactPort: {
      readTrackedPaths: async () => ['src/a.ts', 'src/other.ts'],
      readChangedPaths: async () => ['src/a.ts'],
      readBriefManifest: async () => MANIFEST,
      readBriefFile: async () => PROSE,
      verifyArtifactManifest: async () => ({ outcome: 'sealed' }) as never,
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
    reviewAssessment: {
      openReviewAssessment: async ({ attemptId }) => {
        assessed.push(attemptId);
        return { outcome: 'open' };
      },
    },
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
        inline.push(request);
        return fakes.review(request);
      },
      findReviewReceipt: async (request) => (fakes.receipts.length > 1 ? fakes.receipts.shift()! : fakes.receipts[0]!)(request),
      findLatestReceiptOfKind: async (request) =>
        options.priorFindings !== undefined && request.candidateHeadSha === HEAD_A && request.attemptId === 'attempt-1'
          ? {
              outcome: 'found',
              receipt: {
                receiptId: 'rcpt-prior',
                requestId: 'review-prior',
                kind: 'code-review',
                reviewerModel: 'review-model-1',
                candidateHeadSha: HEAD_A,
                verdict: 'failed',
                findings: Array.from({ length: options.priorFindings }, (_unused, index) => finding('src/a.ts', `rcpt-prior:f-${index}`)),
              },
            }
          : { outcome: 'not-found' },
      recordOutOfScope: async (request) => {
        outOfScope.push(request);
        return { outcome: 'recorded' };
      },
    },
    ...(options.detached === undefined ? {} : { detachedReviews: options.detached }),
    ...(options.beside === undefined
      ? {}
      : { codeReviewBesideBriefCheck: options.beside, evaluateAttemptGate: { evaluateAttemptGate: async () => ({ verdict: 'pending' }) as never } }),
    ...(options.windowMinutes === undefined ? {} : { reviewSeatUnavailableWindowMinutes: options.windowMinutes }),
    ...(options.jobs === false
      ? {}
      : {
          reviewJobs: {
            reserve: async (request) => {
              reserved.push(request);
              return fakes.reserve();
            },
            start: async (job) => {
              started.push(job);
              return fakes.start(job);
            },
            status: async ({ requestId }) => {
              statusReads.push(requestId);
              return fakes.status(requestId);
            },
          },
        }),
  };
  const state = options.state ?? (round === 0 ? 'brief-check' : 'code-review');
  await journal(laneRunConductEntry(newUlid(), RUN_ID, state, NOW));
  if (state === 'awaiting-premerge') {
    await journal(laneRunIntentEntry(newUlid(), RUN_ID, keyOf('accept'), null, NOW));
    await journal(laneRunResultEntry(newUlid(), RUN_ID, keyOf('accept'), 'completed', 'accepted', NOW));
  }
  return {
    deps,
    fakes,
    head,
    inline,
    started,
    statusReads,
    reserved,
    assessed,
    outOfScope,
    entries: () => runJournal.listForRun(RUN_ID),
    record: async () => (await runRepo.get(RUN_ID))!,
    saveRecord: async (patch: object) => {
      const current = (await runRepo.get(RUN_ID))!;
      expect((await runRepo.save({ ...current, ...patch, revision: current.revision + 1 } as never, { holderId: HOLDER, fence: 1, nowIso: NOW } as never)).outcome).toBe('saved');
    },
    intent: async (key: string, requestId: string, recordedAtIso = NOW) =>
      journal(laneRunIntentEntry(newUlid(), RUN_ID, key, requestId, recordedAtIso)),
    enter: async (state: LaneRunStateValue) => journal(laneRunConductEntry(newUlid(), RUN_ID, state, NOW)),
    requestStop: async (mode: 'force' | 'graceful') => {
      const built = mode === 'force' ? laneRunStopForceKey(RUN_ID, 'cli') : laneRunStopKey(RUN_ID, 'cli');
      if (!built.ok) {
        throw new Error('fixture must build a stop key');
      }
      await journal({ ...laneRunIntentEntry(newUlid(), RUN_ID, built.key, null, NOW), mode, expectedRevision: 1 });
    },
    advance: async (nowIso = LATER, startGate?: SessionStartGate, halted = false) => {
      const held = (await runRepo.get(RUN_ID))!.lease!;
      const until = new Date(Date.parse(nowIso) + 5 * 60_000).toISOString();
      if (Date.parse(held.leaseUntilIso) <= Date.parse(nowIso)) {
        await runRepo.acquireLease(RUN_ID, { holderId: HOLDER, observedFence: held.fence, leaseUntilIso: until, nowIso });
      }
      const { fence } = (await runRepo.get(RUN_ID))!.lease!;
      return new AdvanceLaneRunUseCase(deps).advanceLaneRun({ runId: RUN_ID, lease: { holderId: HOLDER, fence }, halted, nowIso, ...(startGate === undefined ? {} : { startGate }) });
    },
  };
}

type Harness = Awaited<ReturnType<typeof harnessOf>>;

function finding(filePath: string, findingId = 'rcpt-1:f-1', summary = 'a defect', severity: ReviewRequestFinding['severity'] = 'major'): ReviewRequestFinding {
  return { findingId, severity, summary, filePath, line: 1 };
}

/** `count` blocking findings, every one of them out of scope. */
function manyFindings(count: number): readonly ReviewRequestFinding[] {
  return Array.from({ length: count }, (_unused, index) => finding('src/other.ts', `rcpt-1:f-${index}`));
}

/** `count` minor findings: they never block a receipt. */
function minorFindings(count: number): readonly ReviewRequestFinding[] {
  return Array.from({ length: count }, (_unused, index) => finding('src/other.ts', `rcpt-1:f-${index}`, 'a nit', 'minor'));
}

/** The findings, and a count of every read of the list other than its length. */
function watchedFindings(findings: readonly ReviewRequestFinding[]) {
  const seen = { reads: 0 };
  const watch = (key: string | symbol): void => {
    seen.reads += key === 'length' ? 0 : 1;
  };
  const list = new Proxy([...findings], {
    get: (target, key) => {
      watch(key);
      return Reflect.get(target, key) as unknown;
    },
    getOwnPropertyDescriptor: (target, key) => {
      watch(key);
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
  });
  return { list, seen };
}

function receiptAnswer(step: ReviewStep, verdict: Verdict, findings: readonly ReviewRequestFinding[] = []) {
  return async (request: { requestId: string; candidateHeadSha: string }) => ({
    outcome: 'found' as const,
    receipt: {
      receiptId: 'rcpt-1',
      requestId: request.requestId,
      kind: step,
      reviewerModel: 'review-model-1',
      candidateHeadSha: request.candidateHeadSha,
      verdict,
      findings,
    },
  });
}

const NOT_FOUND = async (): Promise<FindReviewReceiptResult> => ({ outcome: 'not-found' });
const UNAVAILABLE = async (): Promise<FindReviewReceiptResult> => ({ outcome: 'unavailable', reason: 'unreadable' });
const finished = (exit: ReviewJobExit) => async (): Promise<ReviewJobStatusResult> => ({ state: 'finished', ...TIMES, exit });
const PENDING = { outcome: 'waiting', reason: 'review-pending' };

/** A detached review of the brief check has been started and its intent is pending. */
async function startedHarness(options: HarnessOptions = {}): Promise<Harness> {
  const harness = await harnessOf({ detached: true, ...options });
  expect(await harness.advance(NOW)).toEqual(PENDING);
  expect(harness.started).toHaveLength(1);
  return harness;
}

async function expectNothingWritten(harness: Harness, act: () => Promise<unknown>): Promise<void> {
  // The lease is the pass's own and may change hands; everything else of the run must not.
  const stored = async () => [await harness.entries(), { ...(await harness.record()), lease: null }];
  const before = await stored();
  await act();
  expect(await stored()).toEqual(before);
}

/** The final result of the review key, as journalled. */
async function resultOf(harness: Harness, key: string) {
  const results = (await harness.entries()).filter((entry) => entry.kind === 'result' && entry.key === key);
  expect(results).toHaveLength(1);
  const { outcome, reasonCode, detail } = results[0]!;
  return { outcome, reasonCode, detail };
}

describe('detached reviews', () => {
  it('runs the review inline when detached reviews are off', async () => {
    for (const options of [{}, { detached: false }, { detached: true, jobs: false }]) {
      const harness = await harnessOf(options);
      harness.fakes.review = async (request) => {
        const { receipt } = await receiptAnswer('brief-check', 'passed')(request);
        return { outcome: 'receipt', receipt };
      };
      expect(await harness.advance()).toMatchObject({ outcome: 'acted', reasonCode: 'review-passed' });
      expect(harness.inline).toHaveLength(1);
      expect(harness.started).toEqual([]);
    }
    // A pending intent closes at once, and no job is asked about.
    const crashed = await harnessOf({ detached: false });
    await crashed.intent(keyOf('brief-check'), 'review-1');
    expect(await crashed.advance()).toMatchObject({ outcome: 'acted', reasonCode: 'review-no-receipt' });
    expect(crashed.statusReads).toEqual([]);
  });

  it('starts one detached job and waits review-pending when on', async () => {
    const harness = await startedHarness();
    const other = await harnessOf();
    await other.advance(NOW);
    expect(harness.inline).toEqual([]);
    // The job gets the very request the inline path makes, under an id of its own.
    const { requestId } = harness.started[0]!;
    expect(requestId).toMatch(REVIEW_JOB_REQUEST_ID_PATTERN);
    const request = { ...other.inline[0]!, requestId };
    expect(harness.started[0]).toEqual({
      requestId: request.requestId,
      attemptId: 'attempt-1',
      candidateHeadSha: HEAD_A,
      kind: 'brief-check',
      deadlineSeconds: 2100,
      request,
    });
    const last = (await harness.entries()).at(-1);
    expect(last).toMatchObject({ kind: 'intent', key: keyOf('brief-check'), mintedId: request.requestId });
  });

  it('writes nothing while the job is running and no receipt exists', async () => {
    const harness = await startedHarness();
    await expectNothingWritten(harness, async () => {
      expect(await harness.advance(at(60))).toEqual(PENDING);
      expect(await harness.advance(at(REVIEW_JOB_DEADLINE_MAX_SECONDS + 60))).toEqual(PENDING);
    });
    expect(harness.statusReads).toEqual([harness.started[0]!.requestId, harness.started[0]!.requestId]);
  });

  it('never starts a second job for one intent', async () => {
    const harness = await startedHarness();
    await harness.advance(at(60));
    await harness.advance(at(120));
    expect(harness.started).toHaveLength(1);
    expect(harness.inline).toEqual([]);
  });

  describe('closes the key from the receipt as the inline path does, including the round-0 out-of-path disposition', () => {
    const cases: readonly [string, ReviewStep, HarnessOptions, Verdict, readonly ReviewRequestFinding[], string, string | null][] = [
      ['a pass', 'brief-check', {}, 'passed', [], 'review-passed', null],
      ['a failure', 'brief-check', {}, 'failed', [finding('src/a.ts')], 'review-failed', null],
      ['a failure without findings', 'brief-check', {}, 'failed', [], 'review-unknown', 'unparseable-verdict'],
      ['an out-of-path brief check', 'brief-check', {}, 'failed', [finding('src/other.ts')], 'review-passed', 'out-of-scope-findings'],
      ['an out-of-path code review', 'code-review', { state: 'code-review' }, 'failed', [finding('src/other.ts')], 'review-passed', 'out-of-scope-findings'],
      ['an out-of-path pre-merge review', 'pre-merge', { state: 'awaiting-premerge' }, 'failed', [finding('src/other.ts')], 'review-passed', 'out-of-scope-findings'],
      ['a scoped re-review', 'code-review', { priorFindings: 1 }, 'passed', [], 'review-unknown', 'prior-verdict-missing'],
      ['a pass over the prior-finding cap', 'code-review', { priorFindings: 51 }, 'passed', [], 'review-passed', 'prior-findings-over-cap'],
      ['a failure over the prior-finding cap', 'code-review', { priorFindings: 51 }, 'failed', [finding('src/other.ts')], 'review-failed', 'prior-findings-over-cap'],
      ['a failed receipt past the findings bound', 'brief-check', {}, 'failed', manyFindings(MAX_READ_RECEIPT_FINDINGS + 1), 'review-failed', 'too-many-findings'],
    ];
    it.each(cases)('%s', async (_label, step, options, verdict, findings, reasonCode, detail) => {
      const inline = await harnessOf(options);
      inline.fakes.review = async (request) => ({ outcome: 'receipt', receipt: (await receiptAnswer(step, verdict, findings)(request)).receipt });
      await inline.advance(NOW);
      const key = (await inline.entries()).filter((entry) => entry.kind === 'intent').at(-1)!.key!;

      const harness = await startedHarness(options);
      await harness.saveRecord({
        reviewTransportRetry: { step, head12: harness.head.slice(0, 12), count: 1, nextRetryAtIso: NOW, firstBusyAtIso: NOW },
      });
      harness.fakes.receipts = [receiptAnswer(step, verdict, findings)];
      await harness.advance();

      const closed = await resultOf(harness, key);
      expect(closed).toEqual(await resultOf(inline, key));
      expect(closed).toEqual({ outcome: 'completed', reasonCode, detail });
      expect(harness.outOfScope).toEqual(inline.outOfScope);
      expect((await harness.record()).reviewTransportRetry ?? null).toBeNull();
      expect(harness.statusReads).toEqual([]);
    });

    it('resolves a reconciled inline review as the live path does', async () => {
      // Out-of-path cases and the two over-cap cases, with detached reviews off
      // so the reconcile reads a stored receipt as a crash restart does.
      const parityCases = cases.filter(([, , , , , , detail]) =>
        detail === 'out-of-scope-findings' || detail === 'prior-findings-over-cap',
      );
      expect(parityCases).toHaveLength(5);
      for (const [, step, options, verdict, findings, reasonCode, detail] of parityCases) {
        const inline = await harnessOf({ ...options, detached: false });
        inline.fakes.review = async (request) => ({
          outcome: 'receipt',
          receipt: (await receiptAnswer(step, verdict, findings)(request)).receipt,
        });
        await inline.advance(NOW);
        const key = (await inline.entries()).filter((entry) => entry.kind === 'intent').at(-1)!.key!;
        const liveResult = await resultOf(inline, key);
        expect(liveResult).toEqual({ outcome: 'completed', reasonCode, detail });
        if (detail === 'out-of-scope-findings') {
          expect(inline.outOfScope.length).toBeGreaterThan(0);
        }

        const harness = await harnessOf({ ...options, detached: false });
        await harness.intent(key, 'review-1');
        harness.fakes.receipts = [receiptAnswer(step, verdict, findings)];
        const reconciled = await harness.advance();
        expect(reconciled).toMatchObject({ outcome: 'acted', result: 'reconciled', reasonCode });
        expect(await resultOf(harness, key)).toEqual(liveResult);
        expect(harness.outOfScope).toEqual(inline.outOfScope);
      }
    });

    it('keeps a reconciled strict pass unknown when the cap is not the reason', async () => {
      const harness = await startedHarness({ priorFindings: 1 });
      harness.deps.reviewRequest!.findLatestReceiptOfKind = async () => ({ outcome: 'unavailable', reason: 'unreadable' });
      harness.fakes.receipts = [receiptAnswer('code-review', 'passed')];
      expect(await harness.advance()).toMatchObject({
        outcome: 'acted',
        result: 'reconciled',
        reasonCode: 'review-unknown',
        detail: 'prior-receipt-unreadable',
      });
      const key = (await harness.entries()).filter((entry) => entry.kind === 'intent').at(-1)!.key!;
      expect(await resultOf(harness, key)).toEqual({
        outcome: 'completed',
        reasonCode: 'review-unknown',
        detail: 'prior-receipt-unreadable',
      });
      expect(harness.outOfScope).toEqual([]);
    });

    it.each([
      ['a brief check', 'brief-check', {}],
      ['a first code review', 'code-review', { state: 'code-review' }],
      ['a scoped re-review', 'code-review', { priorFindings: 1 }],
      ['a review over the prior-finding cap', 'code-review', { priorFindings: 51 }],
    ] as const)('never reads the findings of a receipt past the bound, live or reconciled: %s', async (_label, step, options) => {
      for (const verdict of ['passed', 'failed', 'unknown'] as const) {
        const { list, seen } = watchedFindings(manyFindings(MAX_READ_RECEIPT_FINDINGS + 1));
        const expected = {
          outcome: 'completed',
          reasonCode: verdict === 'failed' ? 'review-failed' : 'review-unknown',
          detail: 'too-many-findings',
        };
        const inline = await harnessOf({ ...options, detached: false });
        inline.fakes.review = async (request) => ({ outcome: 'receipt', receipt: (await receiptAnswer(step, verdict, list)(request)).receipt });
        await inline.advance(NOW);
        const key = (await inline.entries()).filter((entry) => entry.kind === 'intent').at(-1)!.key!;
        expect(await resultOf(inline, key)).toEqual(expected);

        const restarted = await harnessOf({ ...options, detached: false });
        await restarted.intent(key, 'review-1');
        const detached = await startedHarness(options);
        for (const harness of [restarted, detached]) {
          harness.fakes.receipts = [receiptAnswer(step, verdict, list)];
          await harness.advance();
          expect(await resultOf(harness, key)).toEqual(expected);
        }
        expect([inline, restarted, detached].flatMap((harness) => harness.outOfScope)).toEqual([]);
        expect(seen.reads).toBe(0);
      }
    });

    it('never reads an earlier receipt past the bound and asks for a review without a scope', async () => {
      const { list, seen } = watchedFindings(minorFindings(MAX_READ_RECEIPT_FINDINGS + 1));
      const withPrior = async (): Promise<Harness> => {
        const harness = await harnessOf({ priorFindings: 1, detached: false });
        const find = harness.deps.reviewRequest!.findLatestReceiptOfKind;
        harness.deps.reviewRequest!.findLatestReceiptOfKind = async (request) => {
          const found = await find(request);
          return found.outcome === 'found' ? { ...found, receipt: { ...found.receipt, findings: list } } : found;
        };
        return harness;
      };
      const inline = await withPrior();
      inline.fakes.review = async (request) => ({ outcome: 'receipt', receipt: (await receiptAnswer('code-review', 'passed')(request)).receipt });
      await inline.advance(NOW);
      expect(inline.inline[0]!.reReview).toBeUndefined();
      const key = (await inline.entries()).filter((entry) => entry.kind === 'intent').at(-1)!.key!;

      const restarted = await withPrior();
      await restarted.intent(key, 'review-1');
      restarted.fakes.receipts = [receiptAnswer('code-review', 'passed')];
      await restarted.advance();
      for (const harness of [inline, restarted]) {
        expect(await resultOf(harness, key)).toEqual({ outcome: 'completed', reasonCode: 'review-passed', detail: 'prior-findings-over-cap' });
      }
      expect(seen.reads).toBe(0);
    });

    it('passes by scope only as many findings as the stored-review rule lifts', async () => {
      for (const [count, outcome] of [[MAX_READ_RECEIPT_FINDINGS, 'passed'], [MAX_READ_RECEIPT_FINDINGS + 1, 'failed']] as const) {
        const harness = await harnessOf({ detached: false });
        const key = keyOf('brief-check');
        await harness.intent(key, 'review-1');
        const answer = receiptAnswer('brief-check', 'failed', manyFindings(count));
        harness.fakes.receipts = [answer];
        await harness.advance();
        expect((await resultOf(harness, key)).reasonCode).toBe(`review-${outcome}`);
        const { receipt } = await answer({ requestId: 'review-1', candidateHeadSha: harness.head });
        const lifted = { ...receipt, clearedByScope: true };
        // The step's result is taken as passed, so the finding count alone decides.
        const entries = (await harness.entries()).map((entry) => (entry.kind === 'result' ? { ...entry, reasonCode: 'review-passed' as const } : entry));
        expect(decideStoredReviewOutcome(lifted, { runId: RUN_ID, round: 0, entries })).toBe(outcome);
      }
    });

    it('keeps a scoped pass with more findings than the bound unknown', async () => {
      // A receipt past the bound is not read, so nothing shows that its pass holds.
      const harness = await startedHarness({ priorFindings: 1 });
      const key = (await harness.entries()).filter((entry) => entry.kind === 'intent').at(-1)!.key!;
      harness.fakes.receipts = [receiptAnswer('code-review', 'passed', minorFindings(MAX_READ_RECEIPT_FINDINGS + 1))];
      expect(await harness.advance()).toMatchObject({
        outcome: 'acted',
        result: 'reconciled',
        reasonCode: 'review-unknown',
        detail: 'too-many-findings',
      });
      expect(await resultOf(harness, key)).toEqual({
        outcome: 'completed',
        reasonCode: 'review-unknown',
        detail: 'too-many-findings',
      });
      expect(harness.outOfScope).toEqual([]);
    });
  });

  it('reads the receipt once more when the job ended after the first read', async () => {
    const ends: readonly (() => Promise<ReviewJobStatusResult>)[] = [
      finished({ kind: 'receipt', reason: null, detail: null }),
      async () => ({ state: 'died', ...TIMES }),
      async () => ({ state: 'timeout', ...TIMES }),
    ];
    for (const status of ends) {
      const harness = await startedHarness();
      harness.fakes.receipts = [NOT_FOUND, receiptAnswer('brief-check', 'passed')];
      harness.fakes.status = status;
      expect(await harness.advance()).toMatchObject({ result: 'reconciled', reasonCode: 'review-passed' });
    }
  });

  it('never accepts a receipt for a different head', async () => {
    const harness = await harnessOf({ detached: true, priorFindings: 1 });
    await harness.advance(NOW);
    const reads: FindReviewReceiptRequest[] = [];
    // Evidence holds a pass of this request at head A only; the run is at head B.
    harness.fakes.receipts = [
      async (request) => {
        reads.push(request);
        return request.candidateHeadSha === HEAD_A
          ? receiptAnswer('code-review', 'passed')(request)
          : { outcome: 'unavailable', reason: 'receipt-mismatch' };
      },
    ];
    harness.fakes.status = finished({ kind: 'receipt', reason: null, detail: null });
    expect(await harness.advance()).toEqual(PENDING);
    expect(reads).toEqual([{ attemptId: 'attempt-2', requestId: harness.started[0]!.requestId, candidateHeadSha: HEAD_B }]);
    // An intent of the earlier head is never closed from anything.
    const moved = await harnessOf({ detached: true, priorFindings: 1 });
    await moved.intent(keyOf('code-review', { head: HEAD_A }), 'review-1');
    moved.fakes.receipts = [receiptAnswer('code-review', 'passed')];
    await expectNothingWritten(moved, async () => {
      expect(await moved.advance()).toEqual({ outcome: 'waiting', reason: 'facts-inconsistent' });
    });
  });

  it('a finished job without a receipt never passes the review', async () => {
    const harness = await startedHarness();
    harness.fakes.status = finished({ kind: 'receipt', reason: null, detail: null });
    await harness.advance();
    expect(await resultOf(harness, keyOf('brief-check'))).toEqual({ outcome: 'completed', reasonCode: 'review-no-receipt', detail: null });
  });

  describe('maps a finished job exit like the inline path: seat-busy, review-refused or review-no-receipt', () => {
    const cases: readonly [string, ReviewJobExit, ReviewRequestResult, object][] = [
      [
        'seat-busy',
        { kind: 'no-receipt', reason: 'review-unavailable', detail: 'transport' },
        { outcome: 'no-receipt', reason: 'review-unavailable', detail: 'transport' },
        { outcome: 'completed', reasonCode: 'seat-busy', detail: 'transport' },
      ],
      [
        'review-refused',
        { kind: 'refused', reason: 'seat-refused', detail: 'seat-off' },
        { outcome: 'refused', reason: 'seat-refused', detail: 'seat-off' },
        { outcome: 'refused', reasonCode: 'review-refused', detail: 'seat-off' },
      ],
      [
        'review-no-receipt',
        { kind: 'no-receipt', reason: 'review-unavailable', detail: 'timeout' },
        { outcome: 'no-receipt', reason: 'review-unavailable', detail: 'timeout' },
        { outcome: 'completed', reasonCode: 'review-no-receipt', detail: 'timeout' },
      ],
    ];
    it.each(cases)('%s', async (_label, exit, inlineResult, expected) => {
      const retry = { step: 'brief-check', head12: HEAD_A.slice(0, 12), count: 1, nextRetryAtIso: NOW, firstBusyAtIso: NOW };
      const inline = await harnessOf();
      inline.fakes.review = async () => inlineResult;
      await inline.saveRecord({ reviewTransportRetry: retry });
      const inlineAnswer = await inline.advance();

      const harness = await startedHarness();
      await harness.saveRecord({ reviewTransportRetry: retry });
      harness.fakes.status = finished(exit);
      expect(await harness.advance()).toEqual(inlineAnswer);
      expect(await resultOf(harness, keyOf('brief-check'))).toEqual(expected);
      expect(await resultOf(inline, keyOf('brief-check'))).toEqual(expected);
      expect((await harness.record()).reviewTransportRetry).toEqual((await inline.record()).reviewTransportRetry);
    });

    it('parks a second base mismatch from its own state, and never from beside the gate', async () => {
      const exit: ReviewJobExit = { kind: 'no-receipt', reason: 'review-unavailable', detail: 'review-base-mismatch' };
      const retry = { step: 'brief-check', head12: HEAD_A.slice(0, 12), count: 1, nextRetryAtIso: NOW, firstBusyAtIso: NOW };
      const cases = [
        { startedIn: 'brief-check', endedIn: 'brief-check', outcome: 'parked' },
        { startedIn: 'gating', endedIn: 'gating', outcome: 'waiting' },
        // The gate ended first: the review keeps its origin.
        { startedIn: 'gating', endedIn: 'brief-check', outcome: 'waiting' },
      ] as const;
      for (const { startedIn, endedIn, outcome } of cases) {
        const harness = await harnessOf({ detached: true, state: startedIn });
        await harness.intent(keyOf('brief-check'), 'review-1');
        if (endedIn !== startedIn) {
          await harness.enter(endedIn);
        }
        await harness.saveRecord({ reviewTransportRetry: retry });
        harness.fakes.status = finished(exit);
        expect(await harness.advance()).toMatchObject({ outcome });
      }
    });
  });

  describe('the code review beside a running brief check (policy.conductor.codeReviewBesideBriefCheck)', () => {
    const BESIDE = { detached: true, beside: true, reviewTools: ['api', 'api'] } as const;
    const kindsOf = (harness: Harness): string[] => harness.started.map((job) => job.kind);
    const statesOf = async (harness: Harness) => (await harness.entries()).flatMap((entry) => (entry.kind === 'conduct' ? [entry.state] : []));
    const reasonsOf = async (harness: Harness) =>
      (await harness.entries()).flatMap((entry) => (entry.kind === 'result' ? [`${entry.key} ${entry.reasonCode}`] : []));

    /** Ends the reviews of the named kinds with these verdicts; the others keep running. */
    function answer(harness: Harness, verdicts: Partial<Record<ReviewStep, Verdict>>): void {
      harness.fakes.receipts = [
        async (request) => {
          const kind = harness.started.find((job) => job.requestId === request.requestId)?.kind as ReviewStep;
          const verdict = verdicts[kind];
          return verdict === undefined
            ? { outcome: 'not-found' }
            : receiptAnswer(kind, verdict, verdict === 'failed' ? [finding('src/a.ts')] : [])(request);
        },
      ];
    }

    it.each(['gating', 'brief-check'] as const)('starts the code review in the step that starts the brief check (%s), and neither twice', async (state) => {
      const harness = await harnessOf({ ...BESIDE, state });
      await harness.advance(NOW);
      expect(kindsOf(harness)).toEqual(['brief-check', 'code-review']);
      expect(harness.reserved.map(({ requestId }) => requestId)).toEqual(harness.started.map(({ requestId }) => requestId));
      await expectNothingWritten(harness, async () => {
        expect(await harness.advance(at(60))).toEqual(PENDING);
        expect(await harness.advance(at(120))).toEqual(PENDING);
      });
      expect(harness.started).toHaveLength(2);
      expect(harness.inline).toEqual([]);
    });

    it.each([
      ['without the key', { ...BESIDE, beside: false }],
      ['with two seats that open their session in the worktree', { ...BESIDE, reviewTools: ['opencode', 'opencode'] }],
    ] as const)('starts only the brief check %s', async (_label, options) => {
      const harness = await harnessOf({ ...options, state: 'gating' });
      await harness.advance(NOW);
      await harness.advance(at(60));
      expect(kindsOf(harness)).toEqual(['brief-check']);
    });

    it('starts the code review in a later step when no slot was free, while the brief check still runs', async () => {
      const harness = await harnessOf({ ...BESIDE, state: 'gating' });
      const { reserve } = harness.fakes;
      harness.fakes.reserve = async () => (harness.started.length === 0 ? { outcome: 'reserved' } : { outcome: 'full' });
      await harness.advance(NOW);
      expect(await harness.advance(at(60))).toEqual(PENDING);
      expect(kindsOf(harness)).toEqual(['brief-check']);
      harness.fakes.reserve = reserve;
      expect(await harness.advance(at(120))).toEqual(PENDING);
      expect(kindsOf(harness)).toEqual(['brief-check', 'code-review']);
    });

    it('waits for no session start beside a running brief check and takes the next free one', async () => {
      const harness = await harnessOf({ ...BESIDE, state: 'gating' });
      harness.deps = { ...harness.deps, sleep: async () => { throw new Error('the step must not wait'); } };
      const gate = new SessionStartSpacing(20_000, null);
      await harness.advance(NOW, gate);
      await harness.advance(at(10), gate);
      expect(kindsOf(harness)).toEqual(['brief-check']);
      await harness.advance(at(20), gate);
      expect(kindsOf(harness)).toEqual(['brief-check', 'code-review']);
    });

    it('starts nothing beside a brief check that itself waits for a slot', async () => {
      const harness = await harnessOf({ ...BESIDE, state: 'gating' });
      harness.fakes.reserve = async () => ({ outcome: 'full' });
      await harness.advance(NOW);
      expect(harness.reserved).toHaveLength(1);
      expect(harness.started).toEqual([]);
    });

    it('a brief check that fails waits for its code review, and one fix round carries both', async () => {
      const harness = await harnessOf({ ...BESIDE, state: 'brief-check' });
      await harness.advance(NOW);
      answer(harness, { 'brief-check': 'failed' });
      expect(await harness.advance(at(60))).toEqual(PENDING);
      answer(harness, { 'brief-check': 'failed', 'code-review': 'failed' });
      await harness.advance(at(120));
      await harness.advance(at(180));
      expect((await reasonsOf(harness)).sort()).toEqual([`${keyOf('brief-check')} review-failed`, `${keyOf('code-review')} review-failed`]);
      expect(await harness.advance(at(240))).toEqual({ outcome: 'entered', state: 'fixing' });
      expect(harness.started).toHaveLength(2);
    });

    it.each(['gating', 'brief-check'] as const)('two worktree seats: the code review starts in the step that reads the failed brief check (%s)', async (state) => {
      const harness = await harnessOf({ ...BESIDE, reviewTools: ['opencode', 'opencode'], state });
      await harness.advance(NOW);
      answer(harness, { 'brief-check': 'failed' });
      expect(await harness.advance(at(60))).toMatchObject({ outcome: 'acted', step: 'brief-check', reasonCode: 'review-failed' });
      expect(kindsOf(harness)).toEqual(['brief-check', 'code-review']);
      expect(await harness.advance(at(120))).toEqual(PENDING);
    });

    it('a passed code review never lets the run go on without a passed brief check', async () => {
      for (const briefCheck of ['failed', undefined] as const) {
        const harness = await harnessOf({ ...BESIDE, state: 'brief-check' });
        await harness.advance(NOW);
        answer(harness, { 'code-review': 'passed', ...(briefCheck === undefined ? {} : { 'brief-check': briefCheck }) });
        for (let step = 1; step <= 4 && !(await statesOf(harness)).includes('fixing'); step += 1) {
          await harness.advance(at(step * 60));
        }
        expect(await statesOf(harness)).toEqual(briefCheck === 'failed' ? ['brief-check', 'fixing'] : ['brief-check']);
        expect(harness.started).toHaveLength(2);
      }
    });

    it('both passed: the run goes through its code-review state to accepting without another review', async () => {
      const harness = await harnessOf({ ...BESIDE, state: 'brief-check' });
      await harness.advance(NOW);
      answer(harness, { 'brief-check': 'passed', 'code-review': 'passed' });
      for (let step = 1; step <= 4; step += 1) {
        await harness.advance(at(step * 60));
      }
      expect(await statesOf(harness)).toEqual(['brief-check', 'code-review', 'accepting']);
      expect(harness.started).toHaveLength(2);
    });

    it('a code review whose job died is not asked again beside the brief check, and does not park the run', async () => {
      const harness = await harnessOf({ ...BESIDE, state: 'brief-check', windowMinutes: 1 });
      await harness.advance(NOW);
      await harness.saveRecord({
        reviewTransportRetry: { step: 'code-review', head12: HEAD_A.slice(0, 12), count: 3, nextRetryAtIso: NOW, firstBusyAtIso: NOW },
      });
      const code = harness.started[1]!.requestId;
      harness.fakes.status = async (requestId) => ({ state: requestId === code ? 'died' : 'running', ...TIMES });
      expect(await harness.advance(at(600))).toEqual({ outcome: 'waiting', reason: 'review-seat-unavailable' });
      expect(await harness.advance(at(660))).toEqual(PENDING);
      expect(harness.started).toHaveLength(2);
      expect((await harness.record()).parked).toBeNull();
    });

    it('starts nothing beside a brief check whose retry waits for a slot', async () => {
      const harness = await harnessOf({ ...BESIDE, state: 'brief-check' });
      harness.fakes.reserve = async () => (harness.started.length === 0 ? { outcome: 'reserved' } : { outcome: 'full' });
      await harness.advance(NOW);
      harness.fakes.status = finished({ kind: 'no-receipt', reason: 'review-unavailable', detail: null });
      expect(await harness.advance(at(60))).toMatchObject({ outcome: 'acted', reasonCode: 'review-no-receipt' });
      const asked = harness.reserved.length;
      expect(await harness.advance(at(120))).toEqual(PENDING);
      expect(harness.reserved).toHaveLength(asked + 1);
      expect(kindsOf(harness)).toEqual(['brief-check']);
    });

    it.each(['force', 'graceful', 'halt'] as const)('starts no code review in a run under a %s', async (mode) => {
      const harness = await harnessOf({ ...BESIDE, state: 'gating' });
      harness.fakes.reserve = async () => (harness.started.length === 0 ? { outcome: 'reserved' } : { outcome: 'full' });
      await harness.advance(NOW);
      harness.fakes.reserve = async () => ({ outcome: 'reserved' });
      if (mode !== 'halt') {
        await harness.requestStop(mode);
      }
      await harness.advance(at(60), undefined, mode === 'halt');
      expect(kindsOf(harness)).toEqual(['brief-check']);
    });
  });

  it('falls through to no-receipt when the job was lost without a receipt', async () => {
    const harness = await startedHarness();
    harness.fakes.status = async () => ({ state: 'lost' });
    expect(await harness.advance()).toEqual({
      outcome: 'acted',
      step: 'brief-check',
      key: keyOf('brief-check'),
      result: 'completed',
      reasonCode: 'review-no-receipt',
    });
    // The next pass opens the retry key with a new request, as for an inline review.
    expect(await harness.advance(at(120))).toEqual(PENDING);
    expect(harness.started).toHaveLength(2);
    expect(harness.started[1]!.requestId).not.toBe(harness.started[0]!.requestId);
  });

  describe('a job that ended without recording an outcome, as when the driver was stopped', () => {
    const died = async (): Promise<ReviewJobStatusResult> => ({ state: 'died', ...TIMES });

    it('closes a died job as an unreachable reviewer and leaves the one retry unspent', async () => {
      const harness = await startedHarness();
      harness.fakes.status = died;
      expect(await harness.advance()).toEqual({ outcome: 'waiting', reason: 'review-seat-unavailable' });
      expect(await resultOf(harness, keyOf('brief-check'))).toEqual({ outcome: 'completed', reasonCode: 'seat-busy', detail: 'transport' });
      expect((await harness.record()).reviewTransportRetry).toMatchObject({ step: 'brief-check', count: 1, firstBusyAtIso: LATER });

      // The review is asked for again, and its own missing receipt still gets the retry.
      const none: ReviewJobExit = { kind: 'no-receipt', reason: 'review-unavailable', detail: null };
      harness.fakes.status = finished(none);
      expect(await harness.advance(at(300))).toEqual(PENDING);
      expect(await harness.advance(at(360))).toMatchObject({ reasonCode: 'review-no-receipt' });
      expect(await harness.advance(at(420))).toEqual(PENDING);
      expect(new Set(harness.started.map((job) => job.requestId)).size).toBe(3);
      expect((await harness.record()).parked).toBeNull();
    });

    it('parks the run once died jobs have filled the unavailable window', async () => {
      const windowMinutes = 20;
      const harness = await startedHarness({ windowMinutes });
      harness.fakes.status = died;
      // The first ended job is read one minute after NOW, which opens the window.
      let answer = await harness.advance(at(60));
      let minute = 1;
      while (answer.outcome !== 'parked' && minute < 200) {
        minute += 1;
        answer = await harness.advance(at(minute * 60));
      }
      expect(answer).toMatchObject({ outcome: 'parked', reason: 'review-seat-unavailable' });
      // The window ended it, not the key budget: it is over, by at most one backoff, and keys are left.
      expect(minute - 1).toBeGreaterThanOrEqual(windowMinutes);
      expect(minute - 1).toBeLessThanOrEqual(windowMinutes + REVIEW_TRANSPORT_BUSY_MAX_BACKOFF_MS / 60_000 + 1);
      expect(harness.started.length).toBeLessThan(LANE_RUN_REVIEW_GENERATION_KEY_BUDGET);
    });

    it('starts no further job before the backoff of the last died one is over', async () => {
      const harness = await startedHarness();
      harness.fakes.status = died;
      let now = 60;
      const delays: number[] = [];
      for (let jobs = 1; jobs <= 5; jobs += 1) {
        expect(await harness.advance(at(now))).toEqual({ outcome: 'waiting', reason: 'review-seat-unavailable' });
        const retry = (await harness.record()).reviewTransportRetry!;
        expect(retry.count).toBe(jobs);
        const delay = (Date.parse(retry.nextRetryAtIso) - Date.parse(at(now))) / 1000;
        delays.push(delay);
        await expectNothingWritten(harness, async () => {
          expect(await harness.advance(at(now + delay - 1))).toEqual({ outcome: 'waiting', reason: 'review-seat-unavailable' });
        });
        expect(harness.started).toHaveLength(jobs);
        now += delay;
        expect(await harness.advance(at(now))).toEqual(PENDING);
        expect(harness.started).toHaveLength(jobs + 1);
        now += 1;
      }
      // The first two ends each move to the other seat at once; from then on the backoff doubles.
      expect(delays).toEqual([0, 0, 60, 120, 240]);
      expect(delays.slice(2)).toEqual([3, 4, 5].map((count) => reviewTransportBusyBackoffMs(count) / 1000));
    });
  });

  it('spends the retry on a job that reached its deadline and repeats it no more often than inline', async () => {
    const harness = await startedHarness();
    harness.fakes.status = async () => ({ state: 'timeout', ...TIMES });
    expect(await harness.advance()).toMatchObject({ outcome: 'acted', result: 'completed', reasonCode: 'review-no-receipt' });
    expect(await resultOf(harness, keyOf('brief-check'))).toEqual({ outcome: 'completed', reasonCode: 'review-no-receipt', detail: 'timeout' });
    expect((await harness.record()).reviewTransportRetry ?? null).toBeNull();
    for (let minute = 2; minute < 200; minute += 1) {
      await harness.advance(at(minute * 60));
    }
    // As often as a timed-out inline review: the retry, then the other seat; the window plays no part.
    const inline = await harnessOf();
    inline.fakes.review = async () => ({ outcome: 'no-receipt', reason: 'review-unavailable', detail: 'timeout' });
    for (let minute = 2; minute < 200; minute += 1) {
      await inline.advance(at(minute * 60));
    }
    const seatsOf = (requests: readonly ReviewRequest[]): string[] => requests.map((request) => request.reviewerModel);
    expect(seatsOf(harness.started.map((job) => job.request))).toEqual(seatsOf(inline.inline));
    expect(harness.started).toHaveLength(4);
    expect((await harness.record()).parked).toEqual((await inline.record()).parked);
    expect((await harness.record()).parked).not.toBeNull();
  });

  it('waits review-pending on an unknown status or unreadable receipt until the intent is older than the deadline', async () => {
    const unknown = async (): Promise<ReviewJobStatusResult> => ({ state: 'unknown' });
    const cases = [
      { receipts: [NOT_FOUND], status: unknown, closes: { outcome: 'completed', reasonCode: 'review-no-receipt', detail: null } },
      { receipts: [UNAVAILABLE], status: unknown, closes: { outcome: 'ambiguous', reasonCode: 'review-unknown', detail: null } },
      {
        receipts: [NOT_FOUND, UNAVAILABLE],
        status: finished({ kind: 'receipt', reason: null, detail: null }),
        closes: { outcome: 'ambiguous', reasonCode: 'review-unknown', detail: null },
      },
    ];
    for (const { receipts, status, closes } of cases) {
      const harness = await startedHarness();
      harness.fakes.status = status;
      harness.fakes.receipts = [...receipts];
      await expectNothingWritten(harness, async () => {
        expect(await harness.advance(at(60))).toEqual(PENDING);
      });
      harness.fakes.receipts = [...receipts];
      expect(await harness.advance(at(REVIEW_JOB_DEADLINE_MAX_SECONDS - 1))).toEqual(PENDING);
      harness.fakes.receipts = [...receipts];
      await harness.advance(at(REVIEW_JOB_DEADLINE_MAX_SECONDS));
      expect(await resultOf(harness, keyOf('brief-check'))).toEqual(closes);
    }
  });

  it('leaves the intent pending when start or status throws', async () => {
    const refusals: readonly (() => Promise<ReviewJobStartResult>)[] = [
      async () => ({ outcome: 'refused', reason: 'job-dir-unwritable' }),
      async () => {
        throw new Error('no executor');
      },
    ];
    for (const start of refusals) {
      const harness = await harnessOf({ detached: true });
      harness.fakes.start = start;
      expect(await harness.advance(NOW)).toEqual(PENDING);
      const entries = await harness.entries();
      expect(entries.at(-1)).toMatchObject({ kind: 'intent', key: keyOf('brief-check') });
      expect(entries.filter((entry) => entry.kind === 'result')).toEqual([]);
      harness.fakes.status = async () => {
        throw new Error('no executor');
      };
      await expectNothingWritten(harness, async () => {
        expect(await harness.advance()).toEqual(PENDING);
      });
    }
  });

  it('reconciles a pre-merge review intent through the detached branch', async () => {
    const harness = await startedHarness({ state: 'awaiting-premerge' });
    expect(harness.started[0]).toMatchObject({ kind: 'pre-merge' });
    await expectNothingWritten(harness, async () => {
      expect(await harness.advance()).toEqual(PENDING);
    });
    harness.fakes.receipts = [receiptAnswer('pre-merge', 'passed')];
    expect(await harness.advance()).toMatchObject({ step: 'pre-merge', result: 'reconciled', reasonCode: 'review-passed' });
  });

  it('waits review-pending without journalling or spending a retry key when the bound is reached', async () => {
    const answers: readonly (() => Promise<ReviewJobReserveResult>)[] = [
      async () => ({ outcome: 'full' }),
      async () => {
        throw new Error('no executor');
      },
    ];
    for (const reserve of answers) {
      const harness = await harnessOf({ detached: true });
      harness.fakes.reserve = reserve;
      await expectNothingWritten(harness, async () => {
        expect(await harness.advance(NOW)).toEqual(PENDING);
        expect(await harness.advance(at(60))).toEqual(PENDING);
      });
      expect(harness.assessed).toEqual([]);
      expect(harness.started).toEqual([]);
      // It asks again under the same id, for the seat it was given, and starts under that id.
      harness.fakes.reserve = async () => ({ outcome: 'reserved' });
      expect(await harness.advance(at(120))).toEqual(PENDING);
      const { requestId } = harness.started[0]!;
      expect(harness.reserved).toEqual(Array.from({ length: 3 }, () => ({ seatKey: 'rev-1', requestId })));
      expect((await harness.entries()).at(-1)).toMatchObject({ kind: 'intent', key: keyOf('brief-check'), mintedId: requestId });
    }
  });

  it('takes no session start while it waits for a slot, and writes nothing when the start has to wait', async () => {
    const harness = await harnessOf({ detached: true });
    let asked = 0;
    let open = false;
    const gate: SessionStartGate = {
      tryStart: () => {
        asked += 1;
        return open ? { ok: true } : { ok: false, retryAfterMs: 1000 };
      },
    };
    await expectNothingWritten(harness, async () => {
      harness.fakes.reserve = async () => ({ outcome: 'full' });
      expect(await harness.advance(NOW, gate)).toEqual(PENDING);
      expect(asked).toBe(0);
      harness.fakes.reserve = async () => ({ outcome: 'reserved' });
      expect(await harness.advance(NOW, gate)).toEqual({ outcome: 'waiting', reason: 'session-stagger' });
    });
    open = true;
    expect(await harness.advance(NOW, gate)).toEqual(PENDING);
    expect(harness.started).toHaveLength(1);
    expect(asked).toBe(2);
  });

  it('asks for no slot when detached reviews are off', async () => {
    const harness = await harnessOf();
    await harness.advance();
    expect(harness.inline).toHaveLength(1);
    expect(harness.reserved).toEqual([]);
  });

  it('a force stop does not wait for a running review, a graceful one does', async () => {
    const forced = await startedHarness();
    await forced.requestStop('force');
    expect(await forced.advance()).toMatchObject({ outcome: 'acted', reasonCode: 'review-no-receipt' });
    const graceful = await startedHarness();
    await graceful.requestStop('graceful');
    expect(await graceful.advance()).toEqual(PENDING);
  });
});
