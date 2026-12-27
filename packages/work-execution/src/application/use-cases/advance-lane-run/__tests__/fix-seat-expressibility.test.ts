/**
 * A fix seat that the run's frozen tool and agent rule out is skipped by the seat fact, the
 * prepared attempt and the recorded next seat. Stores are the in-memory adapters and the prepare
 * use case is the real one; the runner, brief and review ports are fakes.
 */
import { isProxy } from 'node:util/types';
import { describe, expect, it } from 'vitest';

import type { AttemptRecord, WorkOrderRecord } from '../../../../domain/execution-records.js';
import { LaneRun } from '../../../../domain/entities/LaneRun.js';
import type { LaneRunRecord } from '../../../../domain/lane-run-records.js';
import { buildLaneRunStepKey } from '../../../../domain/lane-run-keys.js';
import {
  laneRunConductEntry,
  laneRunIntentEntry,
  laneRunResultEntry,
  type LaneRunResultReasonCode,
} from '../../../../domain/lane-run-step-facts.js';
import { SeatPlan } from '../../../../domain/value-objects/SeatPlan.vo.js';
import { AttemptRepositoryAdapter } from '../../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { AdvanceLaneRunUseCase } from '../../AdvanceLaneRunUseCase.use-case.js';
import type { AdvanceLaneRunDependencies } from '../../AdvanceLaneRunUseCase.use-case.js';
import { PrepareFixAttemptUseCase } from '../../PrepareFixAttemptUseCase.use-case.js';
import { PrepareBriefPackageUseCase, simpleDeterministicHexDigest } from '../../PrepareBriefPackageUseCase.use-case.js';
import { EDIT_ONLY_INSTRUCTION, EDIT_ONLY_MANIFEST_FIELD, withEditOnlyInstruction } from '../../../../domain/edit-only-instruction.js';
import { originalBriefOf } from '../../../../domain/lane-run-handover.js';
import type { PrepareFixAttemptRequest } from '../../../ports/in/PrepareFixAttemptPort.in-port.js';
import type { ExecutionRunnerPort } from '../../../ports/out/ExecutionRunnerPort.out-port.js';
import { gatherFacts, implementerSeatOf } from '../facts.js';
import { fixSeatForDispatch } from '../prepare-dispatch.js';
import {
  confirmedRunAssignment,
  inexpressibleFixSeatIdsOf,
  runAssignmentOf,
  runAssignmentOfManifest,
} from '../run-assignment.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-10-27T10:00:00.000Z';
const LATER = '2026-10-27T10:01:00.000Z';
const HOLDER = 'driver';
const COMMIT = 'a'.repeat(40);
const PROSE = '# Task\n\nFix it.\n';

type Seat = { id: string; model: string; tool: string; agent?: string; variant?: string };

/** An agy seat naming an agent, which no run can express; `AGY_PLAIN` is the same seat without one. */
const AGY: Seat = { id: 'fx-agy', model: 'fix-model-agy', tool: 'agy', agent: 'lane' };
const AGY_PLAIN: Seat = { id: 'fx-agy', model: 'fix-model-agy', tool: 'agy' };
const OPEN_A: Seat = { id: 'fx-a', model: 'fix-model-a', tool: 'opencode' };
const OPEN_B: Seat = { id: 'fx-b', model: 'fix-model-b', tool: 'opencode' };
const REVIEW_FAMILY: Seat = { id: 'fx-rev', model: 'review-model-1', tool: 'opencode' };

const FIRST_PASS: readonly Seat[] = [{ id: 'fp-1', model: 'model-example-1', tool: 'opencode' }];
const REVIEW: readonly Seat[] = [{ id: 'rev-1', model: 'review-model-1', tool: 'opencode' }];

function seatPlan(fix: readonly Seat[], firstPass = FIRST_PASS, review = REVIEW) {
  return { version: 1 as const, 'first-pass': [...firstPass], fix: [...fix], review: [...review] };
}

function manifestText(assignment: unknown): string {
  return JSON.stringify({
    workOrderId: 'wo-example-1',
    projectId: 'project-example-1',
    taskId: 'task-example-1',
    laneId: 'lane-example-1',
    repository: 'example/repo',
    baseCommit: COMMIT,
    policyRevision: 'policy-example-1',
    modelAssignment: assignment,
    independentReviewer: 'review-model-1',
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
  });
}

const ASSIGNMENT = { model: 'model-example-1', variant: 'default', fallbackModel: 'fallback-model', seatTool: 'opencode' };

function firstAttempt(fix: readonly Seat[], manifest: string, agent: string | null = null): AttemptRecord {
  return {
    id: 'attempt-example-1',
    workOrderId: 'wo-example-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/tmp/opencode/wo-example-1/wt-example-1',
    baseCommit: COMMIT,
    state: 'collected',
    outcome: null,
    revision: 0,
    briefDigest: simpleDeterministicHexDigest(PROSE + '\n' + manifest),
    briefPackagePath: '.lane/brief-package',
    sessionId: null,
    completionReceipt: {
      attemptId: 'attempt-example-1',
      sessionId: 'session-example-1',
      endedAtIso: LATER,
      authoritative: true,
      exitStatus: 0,
      stoppedByRequest: false,
    },
    artifacts: { headCommit: COMMIT, commitsSinceBase: [COMMIT], collectedArtifactPaths: [], notes: 'present' },
    runner: {
      kind: 'opencode',
      remotePort: 4166,
      host: 'lane-alias-example',
      hostName: 'lane-host-example',
      agent: null,
      model: null,
      variant: null,
    },
    seatPlan: seatPlan(fix),
    seatSelection: {
      role: 'first-pass',
      seatIndex: 0,
      seatId: 'fp-1',
      model: 'model-example-1',
      tool: 'opencode',
      variant: null,
      agent,
    },
    stopReason: 'none',
    createdAtIso: NOW,
    updatedAtIso: NOW,
  };
}

const WORK_ORDER: WorkOrderRecord = {
  id: 'wo-example-1',
  projectId: 'project-example-1',
  taskId: 'task-example-1',
  laneId: 'lane-example-1',
  repository: 'example/repo',
  baseCommit: COMMIT,
  ownedPaths: [],
  policyRevision: 'policy-example-1',
  prerequisiteWorkOrderIds: [],
  state: 'reviewing',
  revision: 1,
  createdAtIso: NOW,
  updatedAtIso: NOW,
};

interface HarnessOptions {
  readonly fix: readonly Seat[];
  /** The `modelAssignment` of the first attempt's manifest. */
  readonly assignment?: unknown;
  readonly agent?: string | null;
  readonly escalated?: boolean;
  readonly firstPass?: readonly Seat[];
  readonly review?: readonly Seat[];
  /** The first attempt ran on an agy seat, on a brief that opened with the edit-only instruction. */
  readonly agyFirst?: boolean;
  /** Freeze with the real brief use case, where agy seats run edit-only. */
  readonly realBrief?: boolean;
}

function laterAttempts(first: AttemptRecord): AttemptRecord[] {
  return [2, 3].map((ordinal) => ({
    ...first,
    id: 'attempt-example-' + String(ordinal),
    priorAttemptId: 'attempt-example-' + String(ordinal - 1),
  }));
}

async function makeHarness(options: HarnessOptions) {
  const agyFirst = options.agyFirst === true;
  const authored = manifestText(options.assignment ?? (agyFirst ? { ...ASSIGNMENT, seatTool: 'agy' } : ASSIGNMENT));
  const manifest = agyFirst ? JSON.stringify({ ...JSON.parse(authored), ...EDIT_ONLY_MANIFEST_FIELD }) : authored;
  const firstProse = agyFirst ? withEditOnlyInstruction(PROSE) : PROSE;
  const base = firstAttempt(options.fix, manifest, options.agent ?? null);
  const first: AttemptRecord = {
    ...base,
    briefDigest: simpleDeterministicHexDigest(firstProse + '\n' + manifest),
    ...(agyFirst
      ? { runner: { ...base.runner!, kind: 'agy' as const }, seatSelection: { ...base.seatSelection!, tool: 'agy' } }
      : {}),
    seatPlan: seatPlan(options.fix, options.firstPass, options.review),
  };
  // An escalated run is at round 2, so it lists three attempts.
  const attempts = options.escalated === true ? [first, ...laterAttempts(first)] : [first];
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attemptRepo = new AttemptRepositoryAdapter();
  const executionJournal = new ExecutionJournalAdapter();
  const created = LaneRun.create({
    version: 1,
    runId: RUN_ID,
    workOrderId: 'wo-example-1',
    tier: 2,
    seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null },
    round: options.escalated === true ? 2 : 0,
    attemptIds: attempts.map((attempt) => attempt.id),
    prNumber: null,
    parked: null,
    parkCount: options.escalated === true ? 1 : 0,
    lease: null,
    revision: 1,
    runPolicyRevision: 'policy-example-1',
    ...(options.escalated === true
      ? { seatEscalation: { seat: OPEN_A.id, freshSession: true, findings: [] } }
      : {}),
  });
  if (!created.success) {
    throw new Error('fixture must be a valid run: ' + JSON.stringify(created));
  }
  await runRepo.create(created.value.toRecord());
  await runRepo.acquireLease(RUN_ID, {
    holderId: HOLDER,
    observedFence: 0,
    leaseUntilIso: '2026-10-27T10:05:00.000Z',
    nowIso: NOW,
  });
  for (const attempt of attempts) {
    await attemptRepo.saveAttempt(attempt);
  }

  let nextId = 0;
  const newUlid = () => '01JB00000000000000000000' + String(nextId++).padStart(2, '0');
  const key = buildLaneRunStepKey({
    runId: RUN_ID, round: 0, step: 'code-review', seatIndex: 0, attemptOrdinal: null, head12: COMMIT.slice(0, 12), retry: null,
  });
  if (!key.ok) {
    throw new Error('fixture must build a key');
  }
  await runJournal.append(laneRunIntentEntry(newUlid(), RUN_ID, key.key, 'review-' + newUlid(), NOW));
  await runJournal.append(
    laneRunResultEntry(newUlid(), RUN_ID, key.key, 'completed', 'review-failed' as LaneRunResultReasonCode, NOW, null),
  );
  await runJournal.append(
    laneRunConductEntry(newUlid(), RUN_ID, 'fixing', NOW, options.escalated === true ? 'escalation-seat' : null),
  );

  const fixRequests: PrepareFixAttemptRequest[] = [];
  const briefRequests: Parameters<NonNullable<AdvanceLaneRunDependencies['prepareBrief']>['prepareBriefPackage']>[0][] = [];
  const manifestReads = { count: 0 };
  const prose = { text: firstProse };
  const stored = { manifest };
  const prepareFix = new PrepareFixAttemptUseCase({ attemptRepo });
  const realBrief = new PrepareBriefPackageUseCase({
    briefAuthoring: { authorBrief: async () => ({ outcome: 'unavailable', reason: 'unused' }) },
    artifactPort: {
      verifyIgnoredPaths: async ({ candidatePaths }) => ({ outcome: 'ignored', checkedPaths: candidatePaths }),
      placeFrozenBrief: async (brief) => {
        prose.text = brief.proseMarkdown;
        stored.manifest = brief.manifestJson;
        return { outcome: 'placed', prosePath: '.lane/brief.md', manifestPath: '.lane/brief-manifest.json' };
      },
      collectCompletedAttemptArtifacts: async () => { throw new Error('unused'); },
    },
    runnerCommandModeOf: (seatTool) => (seatTool === 'agy' ? 'edit-only' : 'commands-allowed'),
  });

  const deps: AdvanceLaneRunDependencies = {
    runRepo,
    runJournal,
    attemptRepo,
    executionJournal,
    artifactPort: {
      readChangedPaths: async () => ['src/ex.ts'],
      readBriefManifest: async () => {
        manifestReads.count += 1;
        return stored.manifest;
      },
      readBriefFile: async () => prose.text,
      verifyArtifactManifest: async () => ({ outcome: 'sealed' }) as never,
    },
    reconcileAttempt: { reconcileAttempt: async () => ({ outcome: 'refused', reason: 'unused' }) as never },
    admission: { admit: async () => ({ outcome: 'admitted' }) },
    cancelPreparedAttempt: { cancelPreparedAttempt: async () => ({ outcome: 'refused', reason: 'not-prepared' }) as never },
    runnerForAttempt: {
      runnerForAttempt: () => ({
        ok: true,
        runner: { inspectWorktreeRun: async () => ({ state: 'idle' }) } as unknown as ExecutionRunnerPort,
      }),
    },
    newUlid,
    sameModelFamily: (left, right) => left === right,
    workOrderRepo: { findWorkOrderById: async () => WORK_ORDER },
    reviewRequest: {
      requestReview: async () => {
        throw new Error('no review is requested in these tests');
      },
      findReviewReceipt: async (request) => ({
        outcome: 'found',
        receipt: {
          receiptId: 'rcpt-' + request.requestId,
          requestId: request.requestId,
          kind: 'code-review',
          reviewerModel: 'review-model-1',
          candidateHeadSha: COMMIT,
          verdict: 'failed',
          findings: [{ findingId: 'f-1', severity: 'blocker', summary: 'fix it', filePath: 'src/ex.ts', line: 1 }],
        },
      }),
      findLatestReceiptOfKind: async () => ({ outcome: 'not-found' }),
    },
    prepareFixAttempt: {
      prepareFixAttempt: async (request, freezeBrief) => {
        fixRequests.push(request);
        return prepareFix.prepareFixAttempt(request, freezeBrief);
      },
    },
    prepareBrief: options.realBrief === true ? realBrief : {
      prepareBriefPackage: async (request) => {
        briefRequests.push(request);
        prose.text = request.proseMarkdown ?? PROSE;
        return {
          outcome: 'prepared',
          prepared: {
            attemptId: 'attemptId' in request && typeof request.attemptId === 'string' ? request.attemptId : '',
            briefDigest: simpleDeterministicHexDigest(request.proseMarkdown + '\n' + stored.manifest),
            prosePath: '.lane/brief.md',
            manifestPath: '.lane/brief-manifest.json',
            selectedKnowledgeVersions: [],
          },
        };
      },
      previewBriefPackage: async () => {
        throw new Error('no preview in these tests');
      },
    },
    dispatchAttempt: {
      // A start the runner refuses: the attempt is saved cancelled with its stop reason.
      dispatchAttempt: async (request) => {
        const attempt = (await attemptRepo.findAttemptById(request.attemptId)) as AttemptRecord;
        await attemptRepo.saveAttempt({
          ...attempt,
          revision: (attempt.revision ?? 0) + 1,
          state: 'cancelled',
          outcome: 'stopped',
          stopReason: 'rate-limited',
        });
        return { outcome: 'refused', reason: 'runner refused the start' };
      },
    },
    isProxy,
  };

  const advance = () =>
    new AdvanceLaneRunUseCase(deps).advanceLaneRun({
      runId: RUN_ID,
      lease: { holderId: HOLDER, fence: 1 },
      halted: false,
      nowIso: LATER,
    });
  const facts = async () => {
    const record = (await runRepo.get(RUN_ID)) as LaneRunRecord;
    const request = { runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, halted: false, nowIso: LATER };
    return gatherFacts({ deps }, record, await runJournal.listForRun(RUN_ID), request, 'fixing');
  };
  const preparedAttempt = async () =>
    (await attemptRepo.findAttemptById(fixRequests[0]?.fixAttemptId ?? '')) as AttemptRecord;
  /** Prepare, then let the runner refuse the start; answers the recorded dispatch detail. */
  const refusedStartDetail = async (seatTool: 'opencode' | 'agy' = 'opencode'): Promise<string | null | undefined> => {
    await advance();
    await executionJournal.saveCapacityReservation({
      id: newUlid(),
      attemptId: (await preparedAttempt()).id,
      hostId: 'host-example-1',
      slotIndex: 0,
      held: true,
      seatTool,
      reservedAtIso: NOW,
      releasedAtIso: null,
    });
    manifestReads.count = 0;
    await advance();
    const results = (await runJournal.listForRun(RUN_ID)).filter(
      (entry) => entry.kind === 'result' && entry.reasonCode === 'runner-refused',
    );
    return results[0]?.detail;
  };

  return {
    deps, first, fixRequests, briefRequests, manifestReads, stored, prose, advance, facts, preparedAttempt, refusedStartDetail,
    runRepo, runJournal,
  };
}

/** The attempts of a run whose latest fix attempt froze another manifest than the first. */
function disagreeing(first: AttemptRecord, latestManifest: string): AttemptRecord[] {
  return [
    first,
    {
      ...first,
      id: 'attempt-example-2',
      kind: 'fix',
      briefDigest: simpleDeterministicHexDigest(PROSE + '\n' + latestManifest),
    },
  ];
}

function planOf(fix: readonly Seat[]): SeatPlan {
  const created = SeatPlan.create(seatPlan(fix));
  if (created.value === undefined) {
    throw new Error('fixture must be a valid plan');
  }
  return created.value;
}

const manifestOf = (assignment: unknown) => async () =>
  JSON.parse(manifestText(assignment)) as Record<string, unknown>;

describe('fix seats the run cannot express', () => {
  it("goes on to the next expressible fix seat when the chain's seat needs another tool", async () => {
    const harness = await makeHarness({ fix: [AGY, OPEN_A] });
    const gathered = await harness.facts();
    expect(gathered.facts.implementerSeat).toEqual({ ok: true, seatIndex: 1 });
    expect(gathered.inexpressibleSeatIds).toEqual([AGY.id]);
  });

  it('the prepared fix attempt is saved with the expressible seat, not the skipped one', async () => {
    const harness = await makeHarness({ fix: [AGY, OPEN_A] });
    expect(await harness.advance()).toMatchObject({ outcome: 'acted', step: 'prepare', reasonCode: 'prepared' });
    expect(harness.fixRequests[0]?.unhealthySeatIds).toEqual([AGY.id]);
    expect((await harness.preparedAttempt()).seatSelection?.seatId).toBe(OPEN_A.id);
  });

  it('the recorded next seat after a refused start is never one the run cannot express', async () => {
    const harness = await makeHarness({ fix: [OPEN_A, AGY, OPEN_B] });
    expect(await harness.refusedStartDetail()).toBe('next-seat-rate-limited-2');
  });

  it('records that no seat is left when every other fix seat needs another tool', async () => {
    const harness = await makeHarness({ fix: [OPEN_A, AGY] });
    expect(await harness.refusedStartDetail()).toBe('next-seat-rate-limited-none');
  });

  it('answers no seat, and not a transient one, when every remaining fix seat needs another tool', async () => {
    const harness = await makeHarness({ fix: [AGY, { ...AGY, id: 'fx-agy-2' }] });
    expect((await harness.facts()).facts.implementerSeat).toEqual({ ok: false });
    expect(await harness.advance()).toMatchObject({ outcome: 'parked' });
    expect(harness.fixRequests).toHaveLength(0);
    expect(harness.briefRequests).toHaveLength(0);
  });

  it('a recorded advance onto an inexpressible seat is final, not a transient block', async () => {
    const harness = await makeHarness({ fix: [OPEN_A, AGY, OPEN_B] });
    const key = buildLaneRunStepKey({
      runId: RUN_ID, round: 1, step: 'dispatch', seatIndex: 0, attemptOrdinal: 2, head12: null, retry: null,
    });
    if (!key.ok) {
      throw new Error('fixture must build a key');
    }
    const intent = await harness.runJournal.append(
      laneRunIntentEntry(harness.deps.newUlid(), RUN_ID, key.key, 'attempt-example-2', NOW),
    );
    const result = await harness.runJournal.append(
      laneRunResultEntry(
        harness.deps.newUlid(), RUN_ID, key.key, 'refused', 'runner-refused', NOW, 'next-seat-rate-limited-1',
      ),
    );
    expect([intent.outcome, result.outcome]).toEqual(['appended', 'appended']);
    const record = (await harness.runRepo.get(RUN_ID)) as LaneRunRecord;
    const entries = await harness.runJournal.listForRun(RUN_ID);
    const fact = (skipped: readonly string[], barred: readonly string[] = []) =>
      implementerSeatOf(record, 'fixing', entries, [harness.first], harness.deps.sameModelFamily, barred, skipped);
    expect(fact([])).toEqual({ ok: true, seatIndex: 1 });
    expect(fact([], [AGY.id])).toEqual({ ok: false, transient: true });
    expect(fact([AGY.id])).toEqual({ ok: false });
    expect(fact([AGY.id], [AGY.id])).toEqual({ ok: false });
  });

  it("filters nothing when the run's tool cannot be read", async () => {
    const harness = await makeHarness({ fix: [AGY, OPEN_A] });
    const blank: AttemptRecord = { ...harness.first, seatSelection: null, runner: undefined };
    expect(runAssignmentOf([blank])).toBeNull();
    expect(runAssignmentOf([null])).toBeNull();
    const ids = await inexpressibleFixSeatIdsOf(planOf([AGY, OPEN_A]), [blank], manifestOf(ASSIGNMENT), isProxy);
    expect(ids).toEqual([]);
  });

  it('filters nothing when the latest fix manifest disagrees with the first attempt', async () => {
    const harness = await makeHarness({ fix: [AGY, OPEN_A] });
    const other = { ...ASSIGNMENT, seatTool: 'agy' };
    const attempts = disagreeing(harness.first, manifestText(other));
    const plan = planOf([AGY, OPEN_A]);
    expect(await inexpressibleFixSeatIdsOf(plan, attempts, manifestOf(ASSIGNMENT), isProxy)).toEqual([AGY.id]);
    expect(await inexpressibleFixSeatIdsOf(plan, attempts, manifestOf(other), isProxy)).toEqual([]);
    expect(await inexpressibleFixSeatIdsOf(plan, attempts, async () => null, isProxy)).toEqual([]);
    const throwing = async (): Promise<null> => {
      throw new Error('unreadable');
    };
    expect(await inexpressibleFixSeatIdsOf(plan, attempts, throwing, isProxy)).toEqual([]);

    // The same through the verified reader: a manifest with another digest reads as unknown.
    harness.stored.manifest = manifestText(other);
    const gathered = await harness.facts();
    expect(gathered.inexpressibleSeatIds).toEqual([]);
    expect(gathered.facts.implementerSeat).toEqual({ ok: true, seatIndex: 0 });
  });

  it('reads a malformed, oversized or polluted model assignment as unknown and filters nothing', async () => {
    const harness = await makeHarness({ fix: [AGY, OPEN_A] });
    const attempts = [harness.first];
    expect(await confirmedRunAssignment(attempts, manifestOf(ASSIGNMENT))).toEqual({ tool: 'opencode', agent: '' });
    // A missing or null field is the default, not a fault.
    expect(await confirmedRunAssignment(attempts, manifestOf({ seatTool: null }))).toEqual({ tool: 'opencode', agent: '' });
    const bad: unknown[] = [
      undefined,
      null,
      'opencode',
      7,
      [],
      { ...ASSIGNMENT, seatTool: 7 },
      { ...ASSIGNMENT, agent: {} },
      { ...ASSIGNMENT, seatTool: 'opencode' + ' '.repeat(251) },
      { ...ASSIGNMENT, agent: ' '.repeat(257) },
      JSON.parse('{"seatTool":"opencode","__proto__":{"agent":"x"}}') as unknown,
      { ...ASSIGNMENT, constructor: 'x' },
      { ...ASSIGNMENT, prototype: 'x' },
    ];
    for (const assignment of bad) {
      expect(await confirmedRunAssignment(attempts, manifestOf(assignment))).toBeNull();
      expect(await inexpressibleFixSeatIdsOf(planOf([AGY, OPEN_A]), attempts, manifestOf(assignment), isProxy)).toEqual([]);
    }
    // Inherited values never count.
    const inherited = Object.create({ modelAssignment: ASSIGNMENT }) as Record<string, unknown>;
    expect(await confirmedRunAssignment(attempts, async () => inherited)).toBeNull();
  });

  it('reads a model assignment with an unknown key as unknown and filters nothing', async () => {
    const harness = await makeHarness({ fix: [AGY, OPEN_A] });
    const extra = { model: 'm', variant: 'v', seatTool: 'opencode', surprise: true };
    expect(await confirmedRunAssignment([harness.first], manifestOf(extra))).toBeNull();
    expect(await inexpressibleFixSeatIdsOf(planOf([AGY, OPEN_A]), [harness.first], manifestOf(extra), isProxy)).toEqual([]);
  });

  it('reads the latest manifest only in a fix state with a seat the first attempt refuses', async () => {
    const all = await makeHarness({ fix: [OPEN_A, OPEN_B] });
    const record = (await all.runRepo.get(RUN_ID)) as LaneRunRecord;
    const entries = await all.runJournal.listForRun(RUN_ID);
    const request = { runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, halted: false, nowIso: LATER };
    const readsOf = async (harness: typeof all, state: 'fixing' | 'collecting') => {
      let reads = 0;
      await inexpressibleFixSeatIdsOf(
        planOf([OPEN_A, OPEN_B]), [harness.first], async () => { reads += 1; return null; }, isProxy,
      );
      harness.manifestReads.count = 0;
      const gathered = await gatherFacts({ deps: harness.deps }, record, entries, request, state);
      return { reads, ids: gathered.inexpressibleSeatIds, manifestReads: harness.manifestReads.count };
    };
    const nothingRefused = await readsOf(all, 'fixing');
    expect(nothingRefused.reads).toBe(0);
    expect(nothingRefused.ids).toEqual([]);
    const refused = await makeHarness({ fix: [AGY, OPEN_A] });
    const fixing = await readsOf(refused, 'fixing');
    const collecting = await readsOf(refused, 'collecting');
    expect(fixing.ids).toEqual([AGY.id]);
    expect(collecting.ids).toEqual([]);
    // One more read in the fix state than in a state that chooses no fix seat.
    expect(fixing.manifestReads).toBe(nothingRefused.manifestReads + 1);
  });

  it('leaves an escalated run as it is', async () => {
    const harness = await makeHarness({ fix: [OPEN_A, AGY, OPEN_B], escalated: true });
    harness.manifestReads.count = 0;
    const gathered = await harness.facts();
    expect(gathered.inexpressibleSeatIds).toEqual([]);
    expect(gathered.facts.implementerSeat).toEqual({ ok: false, escalation: true });
    expect(harness.manifestReads.count).toBe(0);
  });

  it('keeps first-pass and review selection unchanged', async () => {
    // The first-pass and review seats need another tool too; only the fix choice is filtered.
    const harness = await makeHarness({
      fix: [AGY, OPEN_A],
      firstPass: [{ id: 'fp-agy', model: 'model-example-1', tool: 'agy' }],
    });
    const record = (await harness.runRepo.get(RUN_ID)) as LaneRunRecord;
    const request = { runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, halted: false, nowIso: LATER };
    const ready = await gatherFacts({ deps: harness.deps }, record, [], request, 'ready');
    expect(ready.inexpressibleSeatIds).toEqual([]);
    expect(ready.facts.implementerSeat).toEqual({ ok: true, seatIndex: 0 });
    const fixing = await harness.facts();
    expect(fixing.inexpressibleSeatIds).toEqual([AGY.id]);
    // The review choice is what it is for a run with nothing to skip.
    const plain = await (await makeHarness({ fix: [OPEN_B, OPEN_A] })).facts();
    expect(plain.inexpressibleSeatIds).toEqual([]);
    expect(fixing.facts.reviewSeat).toEqual(plain.facts.reviewSeat);
  });

  it('the chain filter and the dispatch-time check agree on a table of manifests and seats', async () => {
    const seats: Seat[] = [
      OPEN_A,
      { ...OPEN_B, agent: 'lane' },
      AGY_PLAIN,
      { id: 'fx-agy-lane', model: 'm4', tool: 'agy', agent: 'lane' },
    ];
    const rows = [
      { assignment: ASSIGNMENT, agent: null },
      { assignment: { ...ASSIGNMENT, agent: 'lane' }, agent: 'lane' },
      { assignment: { ...ASSIGNMENT, seatTool: 'agy' }, agent: null },
    ];
    const skippedByRow: (readonly string[])[] = [];
    for (const row of rows) {
      const first = firstAttempt(seats, manifestText(row.assignment), row.agent);
      const tool = row.assignment.seatTool;
      const run = { ...first, seatSelection: { ...first.seatSelection!, tool } };
      const skipped = await inexpressibleFixSeatIdsOf(planOf(seats), [run], manifestOf(row.assignment), isProxy);
      const refused = planOf(seats).getSeats('fix').filter((seat, seatIndex) => {
        const attempt: AttemptRecord = {
          ...run,
          kind: 'fix',
          seatSelection: {
            role: 'fix', seatIndex, seatId: seat.id, model: seat.model,
            tool: seat.tool ?? null, variant: null, agent: seat.agent ?? null,
          },
        };
        const answer = fixSeatForDispatch(attempt, { modelAssignment: row.assignment }, isProxy);
        return answer.kind === 'refused';
      });
      expect(skipped).toEqual(refused.map((seat) => seat.id));
      skippedByRow.push(skipped);
    }
    expect(skippedByRow).toEqual([['fx-agy-lane'], [OPEN_A.id, 'fx-agy-lane'], ['fx-agy-lane']]);
  });

  it('skips an agy fix seat naming a variant, as the dispatch-time check would refuse it', async () => {
    const harness = await makeHarness({ fix: [{ ...AGY_PLAIN, variant: 'high' }, OPEN_A] });
    const gathered = await harness.facts();
    expect(gathered.inexpressibleSeatIds).toEqual([AGY_PLAIN.id]);
    expect(gathered.facts.implementerSeat).toEqual({ ok: true, seatIndex: 1 });
    // The variant is the only reason: the same seat without it is not skipped.
    const plain = await (await makeHarness({ fix: [AGY_PLAIN, OPEN_A] })).facts();
    expect(plain.inexpressibleSeatIds).toEqual([]);
    expect(plain.facts.implementerSeat).toEqual({ ok: true, seatIndex: 0 });
  });

  it('a plain agy fix seat is expressible in an opencode run', async () => {
    const harness = await makeHarness({ fix: [AGY_PLAIN, OPEN_A] });
    const gathered = await harness.facts();
    expect(gathered.inexpressibleSeatIds).toEqual([]);
    expect(gathered.facts.implementerSeat).toEqual({ ok: true, seatIndex: 0 });
  });

  it('the seat chosen after a skip passes the reviewer-family rule', async () => {
    const harness = await makeHarness({ fix: [OPEN_A, AGY, REVIEW_FAMILY, OPEN_B] });
    expect(await harness.refusedStartDetail()).toBe('next-seat-rate-limited-3');
  });

  it("reads the run's tool from the first attempt the way the frozen manifest was stamped", async () => {
    const harness = await makeHarness({
      fix: [OPEN_A, { ...OPEN_B, agent: 'lane' }],
      assignment: { ...ASSIGNMENT, agent: 'lane' },
      agent: 'lane',
    });
    expect(await harness.advance()).toMatchObject({ outcome: 'acted', step: 'prepare', reasonCode: 'prepared' });
    const placed = harness.briefRequests[0];
    expect(runAssignmentOf([harness.first])).toEqual({ tool: 'opencode', agent: 'lane' });
    expect(runAssignmentOfManifest({ modelAssignment: placed?.modelAssignment })).toEqual(runAssignmentOf([harness.first]));
    // The seat without an agent is skipped, as the run names one.
    expect((await harness.preparedAttempt()).seatSelection?.seatId).toBe(OPEN_B.id);
  });
});

describe('the edit-only instruction follows the seat that runs the fix round', () => {
  type Harness = Awaited<ReturnType<typeof makeHarness>>;
  const countOf = (text: string) => text.split(EDIT_ONLY_INSTRUCTION).length - 1;

  /** The brief on disk is the one the latest fix attempt was saved with, for that attempt's seat. */
  async function expectFrozenFor(harness: Harness, seat: Seat, ordinal = 0): Promise<void> {
    const attempt = await harness.deps.attemptRepo.findAttemptById(harness.fixRequests[ordinal]!.fixAttemptId);
    expect(attempt?.seatSelection?.seatId).toBe(seat.id);
    const { text } = harness.prose;
    expect(attempt?.briefDigest).toBe(simpleDeterministicHexDigest(text + '\n' + harness.stored.manifest));
    expect(countOf(text)).toBe(seat.tool === 'agy' ? 1 : 0);
    expect(text.startsWith(EDIT_ONLY_INSTRUCTION)).toBe(seat.tool === 'agy');
    expect(JSON.parse(harness.stored.manifest).openingInstruction).toBe(seat.tool === 'agy' ? 'edit-only' : undefined);
    expect(originalBriefOf(text)).toBe(PROSE);
  }

  it.each([
    ['opencode first pass, agy fix seat', false, AGY_PLAIN],
    ['agy first pass, opencode fix seat', true, OPEN_A],
    ['agy first pass, agy fix seat', true, AGY_PLAIN],
    ['opencode first pass, opencode fix seat', false, OPEN_A],
  ] as const)('%s', async (_name, agyFirst, seat) => {
    const harness = await makeHarness({ fix: [seat], agyFirst, realBrief: true });
    expect(await harness.advance()).toMatchObject({ step: 'prepare', result: 'completed' });
    await expectFrozenFor(harness, seat);
  });

  it.each([
    ['agy, then opencode', AGY_PLAIN, OPEN_A],
    ['opencode, then agy', OPEN_A, AGY_PLAIN],
  ] as const)('a refused fix seat hands over to a seat of the other tool: %s', async (_name, refused, next) => {
    const harness = await makeHarness({ fix: [refused, next], realBrief: true });
    expect(await harness.refusedStartDetail(refused.tool as 'opencode' | 'agy')).toBe('next-seat-rate-limited-1');
    await expectFrozenFor(harness, refused);
    for (let pass = 0; pass < 3 && harness.fixRequests.length < 2; pass += 1) {
      await harness.advance();
    }
    await expectFrozenFor(harness, next, 1);
  });

  it('a stop between the freeze and the save leaves no attempt that could run the brief', async () => {
    const harness = await makeHarness({ fix: [AGY_PLAIN], realBrief: true });
    const save = harness.deps.attemptRepo.saveAttempt.bind(harness.deps.attemptRepo);
    harness.deps.attemptRepo.saveAttempt = async () => { throw new Error('stopped'); };
    expect(await harness.advance()).toMatchObject({ result: 'refused', detail: 'prepare-fix-refused' });
    harness.deps.attemptRepo.saveAttempt = save;
    expect(await harness.preparedAttempt()).toBeNull();
    // The unclaimed brief matches no recorded digest, so no later pass can take it for this run's.
    const digest = simpleDeterministicHexDigest(harness.prose.text + '\n' + harness.stored.manifest);
    expect(harness.first.briefDigest).not.toBe(digest);
    expect(await harness.advance()).toMatchObject({ outcome: 'parked' });
  });

  it('a refused brief keeps its own refusal detail and saves no attempt', async () => {
    const harness = await makeHarness({ fix: [AGY_PLAIN] });
    harness.deps.prepareBrief!.prepareBriefPackage = async () => ({
      outcome: 'rejected', reason: 'proseMarkdown must be at most 64 KiB',
    });
    expect(await harness.advance()).toMatchObject({ result: 'refused', detail: 'prepare-brief-rejected-too-large' });
    expect(await harness.preparedAttempt()).toBeNull();
  });
});
