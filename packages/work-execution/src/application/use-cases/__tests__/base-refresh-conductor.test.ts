/**
 * BASE1b: the conductor parks `base-refresh-needed` when a gate failed only
 * outside the owned paths while main moved (no fix round consumed), and the
 * resume of that park refreshes the branch from main through
 * `WorkspacePort.refreshFromMain` and conducts the run back to `ready`.
 * In-memory adapters; the git behaviour itself is proved against real
 * repositories in `workspace-refresh-from-main.test.ts`.
 */

import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import type { AttemptRecord, WorkOrderRecord } from '../../../domain/execution-records.js';
import { LaneRun } from '../../../domain/entities/LaneRun.js';
import type { LaneRunJournalEntryRecord, LaneRunJournalOutcome } from '../../../domain/lane-run-journal.js';
import { buildLaneRunStepKey } from '../../../domain/lane-run-keys.js';
import type { LaneRunKeyStep } from '../../../domain/lane-run-records.js';
import {
  LANE_RUN_PARK_QUALIFIER,
  LANE_RUN_PARK_REASONS,
} from '../../../domain/lane-run-records.js';
import type { LaneRunParkRecord, LaneRunRecord } from '../../../domain/lane-run-records.js';
import {
  LANE_RUN_RESULT_REASON_CODES,
  laneRunConductEntry,
  laneRunIntentEntry,
  laneRunResultEntry,
} from '../../../domain/lane-run-step-facts.js';
import type { LaneRunResultReasonCode } from '../../../domain/lane-run-step-facts.js';
import { canEnterLaneRunState, checkLaneRunResume } from '../../../domain/lane-run-transitions.js';
import type { LaneRunStateValue } from '../../../domain/value-objects/LaneRunState.vo.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import type { GatePredicateResult } from '../../ports/out/GatePredicatePort.out-port.js';
import type { ProjectProfileView } from '../../ports/out/ProjectProfileReadPort.out-port.js';
import type {
  RefreshFromMainRequest,
  RefreshFromMainResult,
  ResolveBaseTipRequest,
  ResolveBaseTipResult,
} from '../../ports/out/WorkspacePort.out-port.js';
import { AdvanceLaneRunUseCase } from '../AdvanceLaneRunUseCase.use-case.js';
import type { AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';
import { simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';
import { ResumeLaneRunUseCase } from '../ResumeLaneRunUseCase.use-case.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-10-27T10:00:00.000Z';
const LATER = '2026-10-27T10:01:00.000Z';
const LEASE_UNTIL = '2026-10-27T10:05:00.000Z';
const HOLDER = 'driver';
const BASE_COMMIT = 'a'.repeat(40);
const HEAD_COMMIT = 'b'.repeat(40);
const HEAD_OTHER = 'd'.repeat(40);
const NEW_MAIN = 'c'.repeat(40);
const NEW_HEAD = 'e'.repeat(40);
const HEAD12 = HEAD_COMMIT.slice(0, 12);
const WORKTREE = '/tmp/opencode/wo-example-1/wt-example-1';
const CLONE = '/srv/clones/example';
const OWNED_FILE = 'packages/example/src/owned.test.ts';
const UNRELATED_FILE = 'apps/unrelated/src/other.test.ts';

const FULL_MANIFEST_JSON = JSON.stringify({
  workOrderId: 'wo-example-1',
  projectId: 'project-example-1',
  taskId: 'task-example-1',
  laneId: 'lane-example-1',
  repository: 'example/repo',
  baseCommit: BASE_COMMIT,
  policyRevision: 'policy-example-1',
  modelAssignment: { model: 'model-example-1', variant: 'default', fallbackModel: 'fallback-model', seatTool: 'opencode' },
  independentReviewer: 'review-model-1',
  ownedPaths: ['packages/example/src'],
  allowedPathPrefixes: ['packages/example/src'],
  permissions: ['filesystem:worktree'],
  acceptanceChecks: ['check-1'],
  acceptanceSpec: { commitRequired: true, diffCheck: true, commands: [{ argv: ['corepack', 'yarn', 'test'] }] },
  stepLimit: 100,
  timeLimitSeconds: 2700,
  resourceBounds: { cpu: '2' },
  expectedArtifacts: [],
  ownerDecisionReferences: [],
  prNotes: { hardToUndo: 'undo', assumptions: 'assume', challengeThis: 'challenge' },
});

const BRIEF_PROSE = '# Task\n';

const SEAT_PLAN = {
  version: 1 as const,
  'first-pass': [{ id: 'fp-1', model: 'model-example-1', tool: 'opencode' }],
  fix: [{ id: 'fx-1', model: 'fix-model-1', tool: 'opencode' }],
  review: [{ id: 'rev-1', model: 'review-model-1', tool: 'opencode' }],
};

const WORK_ORDER: WorkOrderRecord = {
  id: 'wo-example-1',
  projectId: 'project-example-1',
  taskId: 'task-example-1',
  laneId: 'lane-example-1',
  repository: 'example/repo',
  baseCommit: BASE_COMMIT,
  ownedPaths: ['packages/example/src'],
  policyRevision: 'policy-example-1',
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

const PROFILE: ProjectProfileView = {
  projectId: 'project-example-1',
  status: 'active',
  repository: 'example/repo',
  clones: { 'lane-host-example': { path: CLONE, worktreeRoot: '/srv/worktrees' } },
  gateProcedures: [],
  revision: 1,
};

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

function runRecord(overrides: Record<string, unknown> = {}): LaneRunRecord {
  const result = LaneRun.create({ ...BASE_RECORD, ...overrides });
  expect(result.success).toBe(true);
  if (!result.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  return result.value.toRecord();
}

function collectedAttempt(id = 'attempt-example-1', headCommit = HEAD_COMMIT, baseCommit = BASE_COMMIT): AttemptRecord {
  return {
    id,
    workOrderId: 'wo-example-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: WORKTREE,
    baseCommit,
    state: 'collected',
    outcome: null,
    revision: 0,
    briefDigest: simpleDeterministicHexDigest(BRIEF_PROSE + '\n' + FULL_MANIFEST_JSON),
    briefPackagePath: '.lane/brief-package',
    sessionId: null,
    completionReceipt: {
      attemptId: id,
      sessionId: 'session-example-1',
      endedAtIso: LATER,
      authoritative: true,
      exitStatus: 0,
      stoppedByRequest: false,
    },
    artifacts: { headCommit, commitsSinceBase: [headCommit], collectedArtifactPaths: [], notes: 'present' },
    runner: RUNNER,
    seatPlan: SEAT_PLAN,
    seatSelection: { role: 'first-pass', seatIndex: 0, seatId: 'fp-1', model: 'model-example-1', tool: 'opencode', variant: null, agent: null },
    stopReason: 'none',
    createdAtIso: NOW,
    updatedAtIso: NOW,
  };
}

let ulidCounter = 0;
function newUlid(): string {
  ulidCounter += 1;
  return '01JB0000000000000000' + String(ulidCounter).padStart(6, '0');
}

function stepKey(step: LaneRunKeyStep, round: number, head12: string | null, extra: { attemptOrdinal?: number | null; retry?: number | null } = {}): string {
  const built = buildLaneRunStepKey({
    runId: RUN_ID,
    round,
    step,
    seatIndex: 0,
    attemptOrdinal: extra.attemptOrdinal ?? (step === 'collect' ? 1 : null),
    head12,
    retry: extra.retry ?? null,
  });
  if (!built.ok) {
    throw new Error('fixture must build a step key');
  }
  return built.key;
}

const gateKey = (head12 = HEAD12, round = 0): string => stepKey('gate', round, head12);

function gatePredicate(name: string, verdict: GatePredicateResult['verdict'], extra: Partial<GatePredicateResult> = {}): GatePredicateResult {
  return {
    name,
    kind: 'command',
    verdict,
    exitCode: verdict === 'fail' ? 1 : verdict === 'pass' ? 0 : null,
    durationMs: 1,
    detail: verdict,
    ...extra,
  };
}

function failedGate(failingFiles: readonly string[] = [UNRELATED_FILE], extra: Partial<GatePredicateResult> = {}): GatePredicateResult[] {
  return [
    { name: 'commit', kind: 'commit', verdict: 'pass', exitCode: null, durationMs: 1, detail: 'pass' },
    gatePredicate('command 1', 'fail', { failingFiles, ...extra }),
  ];
}

interface Harness {
  readonly runRepo: LaneRunRepositoryAdapter;
  readonly runJournal: LaneRunJournalAdapter;
  readonly attemptRepo: AttemptRepositoryAdapter;
  readonly deps: AdvanceLaneRunDependencies;
  readonly tipRequests: ResolveBaseTipRequest[];
}

interface GateOptions {
  readonly record?: LaneRunRecord;
  readonly attempts?: readonly AttemptRecord[];
  readonly results?: readonly GatePredicateResult[];
  readonly tip?: ResolveBaseTipResult | 'unwired';
  readonly profile?: 'unwired' | 'absent';
  readonly seed?: (harness: Harness) => Promise<void>;
  readonly state?: LaneRunStateValue;
}

async function appendEntry(harness: Harness, entry: LaneRunJournalEntryRecord): Promise<void> {
  expect((await harness.runJournal.append(entry)).outcome).toBe('appended');
}

async function appendResult(
  harness: Harness,
  key: string,
  outcome: LaneRunJournalOutcome,
  reasonCode: LaneRunResultReasonCode,
): Promise<void> {
  const existing = await harness.runJournal.listForKey(key);
  if (!existing.some((entry) => entry.kind === 'intent')) {
    await appendEntry(harness, laneRunIntentEntry(newUlid(), RUN_ID, key, null, NOW));
  }
  await appendEntry(harness, laneRunResultEntry(newUlid(), RUN_ID, key, outcome, reasonCode, NOW, null));
}

async function conduct(harness: Harness, state: LaneRunStateValue): Promise<void> {
  await appendEntry(harness, laneRunConductEntry(newUlid(), RUN_ID, state, NOW));
}

/** A collected head whose gate verdict is `failed`, in state `gating`, with main moved past the run's base. */
async function gateFlow(options: GateOptions = {}): Promise<Harness> {
  const record = options.record ?? runRecord();
  const attempts = options.attempts ?? [collectedAttempt()];
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attemptRepo = new AttemptRepositoryAdapter();
  const executionJournal = new ExecutionJournalAdapter();
  const tipRequests: ResolveBaseTipRequest[] = [];
  expect((await runRepo.create(record)).outcome).toBe('saved');
  expect(
    (await runRepo.acquireLease(record.runId, { holderId: HOLDER, observedFence: 0, leaseUntilIso: LEASE_UNTIL, nowIso: NOW })).outcome,
  ).toBe('saved');
  for (const attempt of attempts) {
    await attemptRepo.saveAttempt(attempt);
  }
  const latest = attempts[attempts.length - 1]!;
  const tip = options.tip ?? { outcome: 'resolved', tip: NEW_MAIN };
  const deps: AdvanceLaneRunDependencies = {
    runRepo,
    runJournal,
    attemptRepo,
    executionJournal,
    artifactPort: {
      readChangedPaths: async () => null,
      readBriefManifest: async () => FULL_MANIFEST_JSON,
      readBriefFile: async () => BRIEF_PROSE,
      verifyArtifactManifest: async () => ({ outcome: 'sealed' }) as never,
    },
    reconcileAttempt: {
      reconcileAttempt: async () => ({
        outcome: 'active',
        attempt: latest,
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
    workOrderRepo: { findWorkOrderById: async () => WORK_ORDER },
    evaluateAttemptGate: {
      evaluateAttemptGate: async () => ({ verdict: 'failed', results: options.results ?? failedGate() }) as never,
    },
    reviewAssessment: { openReviewAssessment: async () => ({ outcome: 'open' }) as never },
    gateReceipts: { recordGateReceipts: async (request) => ({ outcome: 'recorded' as const, count: request.receipts.length }) },
    isProxy: types.isProxy,
    ...(tip === 'unwired'
      ? {}
      : {
          resolveBaseTip: {
            resolveBaseTip: async (request: ResolveBaseTipRequest): Promise<ResolveBaseTipResult> => {
              tipRequests.push(request);
              return tip;
            },
          },
        }),
    ...(options.profile === 'unwired'
      ? {}
      : { profileRead: { readProjectProfile: async () => (options.profile === 'absent' ? null : PROFILE) } }),
  };
  const harness: Harness = { runRepo, runJournal, attemptRepo, deps, tipRequests };
  await appendResult(harness, stepKey('collect', record.round, null), 'completed', 'collected');
  await options.seed?.(harness);
  await conduct(harness, options.state ?? 'gating');
  return harness;
}

async function advance(harness: Harness) {
  return new AdvanceLaneRunUseCase(harness.deps).advanceLaneRun({
    runId: RUN_ID,
    lease: { holderId: HOLDER, fence: 1 },
    halted: false,
    nowIso: LATER,
  });
}

async function gateResults(harness: Harness, key: string): Promise<readonly LaneRunJournalEntryRecord[]> {
  return (await harness.runJournal.listForKey(key)).filter((entry) => entry.kind === 'result');
}

describe('BASE1b domain additions', () => {
  it('adds both park reasons and result codes, and no qualifier', () => {
    for (const reason of ['base-refresh-needed', 'base-refresh-conflict'] as const) {
      expect(LANE_RUN_PARK_REASONS).toContain(reason);
      expect(LANE_RUN_PARK_QUALIFIER[reason]).toBe('none');
      expect(LANE_RUN_RESULT_REASON_CODES).toContain(reason);
    }
    expect(LANE_RUN_RESULT_REASON_CODES).toContain('base-refreshed-from-main');
  });

  it('enters ready from a parked run only for a base-refresh park', () => {
    expect(canEnterLaneRunState('parked', 'ready', 'gating')).toBe(false);
    expect(canEnterLaneRunState('parked', 'ready', 'gating', false, undefined, false, false)).toBe(false);
    expect(canEnterLaneRunState('parked', 'ready', 'gating', false, undefined, false, true)).toBe(true);
    // The flag opens only that one exit.
    expect(canEnterLaneRunState('parked', 'merging', 'gating', false, undefined, false, true)).toBe(false);
  });

  it('keeps a base-refresh-needed park resumable to its parkedFrom state and refuses a conflict park', () => {
    const parked = (reason: 'base-refresh-needed' | 'base-refresh-conflict'): LaneRunRecord =>
      runRecord({ parked: { reason, qualifier: null, parkedFrom: 'gating', questionId: null }, parkCount: 1 });
    const input = (record: LaneRunRecord) => ({ record, state: 'parked' as const, stopMode: null, expectedRevision: record.revision });
    expect(checkLaneRunResume(input(parked('base-refresh-needed')))).toEqual({ ok: true, to: 'gating' });
    expect(checkLaneRunResume(input(parked('base-refresh-conflict')))).toEqual({ ok: false, reason: 'base-refresh-conflict' });
  });
});

describe('AdvanceLaneRunUseCase base-refresh park', () => {
  it('parks base-refresh-needed without raising round', async () => {
    const harness = await gateFlow();

    expect(await advance(harness)).toEqual({ outcome: 'parked', reason: 'base-refresh-needed', qualifier: null });

    const saved = await harness.runRepo.get(RUN_ID);
    expect(saved?.parked).toMatchObject({ reason: 'base-refresh-needed', qualifier: null, parkedFrom: 'gating' });
    expect(saved?.round).toBe(0);
    expect(saved?.attemptIds).toEqual(['attempt-example-1']);
    // The gate key closed without `gate-failed`, so no fix round is built from it.
    expect(await gateResults(harness, gateKey())).toEqual([
      expect.objectContaining({ outcome: 'completed', reasonCode: 'base-refresh-needed' }),
    ]);
    // The tip of main was resolved for the run's own clone and host, never another base.
    expect(harness.tipRequests).toEqual([
      expect.objectContaining({ clonePath: CLONE, baseBranch: 'main', expectedRepository: 'example/repo' }),
    ]);
  });

  it('falls back to gate-failed when base tip is unwired or unknown', async () => {
    const fallbacks: readonly [string, GateOptions][] = [
      ['resolveBaseTip unwired', { tip: 'unwired' }],
      ['profileRead unwired', { profile: 'unwired' }],
      ['profile absent', { profile: 'absent' }],
      ['tip missing', { tip: { outcome: 'missing' } }],
      ['tip unknown', { tip: { outcome: 'unknown' } }],
      ['tip refused', { tip: { outcome: 'refused', reason: 'invalid-request' } }],
      ['main has not moved', { tip: { outcome: 'resolved', tip: BASE_COMMIT } }],
      ['a failing file is owned', { results: failedGate([UNRELATED_FILE, OWNED_FILE]) }],
      ['the failing files are truncated', { results: failedGate([UNRELATED_FILE], { failingFilesTruncated: true }) }],
      ['no failing file is named', { results: failedGate([]) }],
    ];
    for (const [label, options] of fallbacks) {
      const harness = await gateFlow(options);
      const result = await advance(harness);
      expect(result, label).toEqual({
        outcome: 'acted',
        step: 'gate',
        key: gateKey(),
        result: 'completed',
        reasonCode: 'gate-failed',
      });
      expect((await harness.runRepo.get(RUN_ID))?.parked, label).toBeNull();
    }
  });

  it('falls back to gate-failed when the base tip read throws', async () => {
    const harness = await gateFlow();
    Object.assign(harness.deps, {
      resolveBaseTip: {
        resolveBaseTip: async () => {
          throw new Error('forge unreadable');
        },
      },
    });
    expect(await advance(harness)).toMatchObject({ outcome: 'acted', step: 'gate', reasonCode: 'gate-failed' });
  });

  it('does not park base-refresh-needed twice in one round', async () => {
    // An earlier gate key of the same round already closed `base-refresh-needed`; the resume that
    // followed wrote its result on the resume key, which carries no round, so only the gate key can prove it.
    const harness = await gateFlow({
      seed: async (seeded) => {
        await appendResult(seeded, gateKey(HEAD_OTHER.slice(0, 12)), 'completed', 'base-refresh-needed');
      },
    });

    expect(await advance(harness)).toEqual({
      outcome: 'acted',
      step: 'gate',
      key: gateKey(),
      result: 'completed',
      reasonCode: 'gate-failed',
    });
    expect((await harness.runRepo.get(RUN_ID))?.parked).toBeNull();
  });

  it('does not refresh once a push or pull request result exists', async () => {
    for (const step of ['push', 'open-pr'] as const) {
      const harness = await gateFlow({
        seed: async (seeded) => {
          await appendResult(seeded, stepKey(step, 0, HEAD12), 'completed', step === 'push' ? 'pushed' : 'pr-opened');
        },
      });
      expect(await advance(harness), step).toMatchObject({ outcome: 'acted', step: 'gate', reasonCode: 'gate-failed' });
    }
  });

  it('refreshes only at round 0', async () => {
    const fixAttempt = { ...collectedAttempt('attempt-example-2'), kind: 'fix' as const, fixNumber: 1, priorAttemptId: 'attempt-example-1' };
    const harness = await gateFlow({
      record: runRecord({ round: 1, attemptIds: ['attempt-example-1', 'attempt-example-2'] }),
      attempts: [collectedAttempt(), fixAttempt],
    });
    const result = await advance(harness);
    expect(result).not.toMatchObject({ outcome: 'parked', reason: 'base-refresh-needed' });
    expect((await harness.runRepo.get(RUN_ID))?.parked?.reason).not.toBe('base-refresh-needed');
    expect(harness.tipRequests).toEqual([]);
  });
});

const REFRESH_PARK: LaneRunParkRecord = {
  reason: 'base-refresh-needed',
  qualifier: null,
  parkedFrom: 'gating',
  questionId: null,
};
const RESUME_KEY = `${RUN_ID}/park/1/resume@cli`;

interface ResumeFixture {
  readonly repo: LaneRunRepositoryAdapter;
  readonly journal: LaneRunJournalAdapter;
  readonly resume: ResumeLaneRunUseCase;
  readonly refreshRequests: RefreshFromMainRequest[];
}

interface ResumeOptions {
  readonly refresh?: RefreshFromMainResult | 'unwired' | 'throws';
  readonly round?: number;
  readonly state?: LaneRunStateValue;
  readonly attempt?: AttemptRecord | null;
}

async function resumeFlow(options: ResumeOptions = {}): Promise<ResumeFixture> {
  const repo = new LaneRunRepositoryAdapter();
  const journal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const round = options.round ?? 0;
  const attemptIds = ['attempt-example-1'];
  while (attemptIds.length < round + 1) {
    attemptIds.push(`attempt-example-${attemptIds.length + 1}`);
  }
  expect((await repo.create(runRecord())).outcome).toBe('saved');
  expect((await repo.acquireLease(RUN_ID, { holderId: HOLDER, observedFence: 0, leaseUntilIso: LEASE_UNTIL, nowIso: NOW })).outcome).toBe('saved');
  expect(
    (
      await repo.save(
        runRecord({ parked: REFRESH_PARK, parkCount: 1, revision: 2, round, attemptIds, lease: { holderId: HOLDER, fence: 1, leaseUntilIso: LEASE_UNTIL } }),
        { holderId: HOLDER, fence: 1, nowIso: NOW },
      )
    ).outcome,
  ).toBe('saved');
  expect((await journal.append(laneRunConductEntry(newUlid(), RUN_ID, options.state ?? 'parked', NOW))).outcome).toBe('appended');
  const attempt = options.attempt === undefined ? collectedAttempt() : options.attempt;
  const refreshRequests: RefreshFromMainRequest[] = [];
  const refresh = options.refresh ?? { outcome: 'refreshed', newBaseCommit: NEW_MAIN, newHeadCommit: NEW_HEAD };
  const resume = new ResumeLaneRunUseCase({
    runRepo: repo,
    runJournal: journal,
    newUlid,
    attemptRepo: { findAttemptById: async () => attempt },
    ...(refresh === 'unwired'
      ? {}
      : {
          workspaceRefresh: {
            refreshFromMain: async (request: RefreshFromMainRequest): Promise<RefreshFromMainResult> => {
              refreshRequests.push(request);
              if (refresh === 'throws') {
                throw new Error('refresh fault');
              }
              return refresh;
            },
          },
        }),
  });
  return { repo, journal, resume, refreshRequests };
}

async function seedPendingResume(fx: ResumeFixture): Promise<void> {
  const appended = await fx.journal.append({
    ...laneRunIntentEntry(newUlid(), RUN_ID, RESUME_KEY, null, NOW),
    expectedRevision: 2,
  } as LaneRunJournalEntryRecord);
  expect(appended.outcome).toBe('appended');
}

function apply(fx: ResumeFixture) {
  return fx.resume.applyPendingResume({ runId: RUN_ID, lease: { holderId: HOLDER, fence: 1 }, nowIso: LATER } as never);
}

async function resultsOf(fx: ResumeFixture, key = RESUME_KEY): Promise<readonly LaneRunJournalEntryRecord[]> {
  return (await fx.journal.listForKey(key)).filter((entry) => entry.kind === 'result');
}

describe('ResumeLaneRunUseCase base-refresh resume', () => {
  it('refreshes and conducts to ready with newBaseCommit detail', async () => {
    const fx = await resumeFlow({ round: 1 });
    await seedPendingResume(fx);

    expect(await apply(fx)).toEqual({ outcome: 'resumed', to: 'ready', key: RESUME_KEY });

    // The refresh was asked for the latest attempt's worktree, base and collected head, on its host.
    expect(fx.refreshRequests).toEqual([
      { worktreePath: WORKTREE, oldBaseCommit: BASE_COMMIT, headCommit: HEAD_COMMIT, recordedHost: RUNNER },
    ]);
    const saved = await fx.repo.get(RUN_ID);
    expect(saved?.parked).toBeNull();
    expect(saved?.round).toBe(1);
    expect(saved?.attemptIds).toEqual(['attempt-example-1', 'attempt-example-2']);
    const entries = await fx.journal.listForRun(RUN_ID);
    expect(entries[entries.length - 2]).toMatchObject({ kind: 'conduct', state: 'ready' });
    expect(await resultsOf(fx)).toEqual([
      expect.objectContaining({ outcome: 'completed', reasonCode: 'base-refreshed-from-main', detail: NEW_MAIN }),
    ]);
  });

  it('parks base-refresh-conflict on cherry-pick conflict and stays parked on unwired or failed refresh', async () => {
    const conflict = await resumeFlow({ refresh: { outcome: 'conflict' } });
    await seedPendingResume(conflict);
    expect(await apply(conflict)).toEqual({ outcome: 'refused', key: RESUME_KEY, reason: 'base-refresh-conflict' });
    expect((await conflict.repo.get(RUN_ID))?.parked).toMatchObject({ reason: 'base-refresh-conflict', qualifier: null, parkedFrom: 'gating' });
    expect(await resultsOf(conflict)).toEqual([expect.objectContaining({ outcome: 'refused', reasonCode: 'base-refresh-conflict' })]);
    // The conflict park is not resumable by a plain request.
    expect(
      await conflict.resume.requestResume({ runId: RUN_ID, via: 'cli', entryId: newUlid(), nowIso: LATER, expectedRevision: 3 } as never),
    ).toEqual({ outcome: 'refused', reason: 'base-refresh-conflict' });

    const stays: readonly [string, ResumeOptions][] = [
      ['unwired', { refresh: 'unwired' }],
      ['refused', { refresh: { outcome: 'refused', reason: 'dirty-worktree' } }],
      ['unknown', { refresh: { outcome: 'unknown', reason: 'git fetch did not answer' } }],
      ['throws', { refresh: 'throws' }],
      ['no attempt', { attempt: null }],
    ];
    for (const [label, options] of stays) {
      const fx = await resumeFlow(options);
      await seedPendingResume(fx);
      const result = await apply(fx);
      expect(result.outcome, label).toBe('refused');
      if (label === 'unwired' || label === 'refused') {
        expect(result, label).toMatchObject({ reason: 'base-refresh-needed' });
      }
      expect((await fx.repo.get(RUN_ID))?.parked, label).toMatchObject({ reason: 'base-refresh-needed' });
      const entries = await fx.journal.listForRun(RUN_ID);
      expect(entries.filter((entry) => entry.kind === 'conduct').map((entry) => entry.state), label).toEqual(['parked']);
    }
  });

  it('refuses the refresh of a lane that works in a repository of its own before anything is written', async () => {
    const laneFolder = { form: 'own', baseCommit: BASE_COMMIT, receivedHead: HEAD_COMMIT } as const;
    const fx = await resumeFlow({ attempt: { ...collectedAttempt(), laneFolder } });
    await seedPendingResume(fx);
    expect(await apply(fx)).toEqual({ outcome: 'refused', key: RESUME_KEY, reason: 'own-lane-not-rebuilt' });
    expect(fx.refreshRequests).toEqual([]);
    expect((await fx.repo.get(RUN_ID))?.parked).toMatchObject({ reason: 'base-refresh-needed' });
    expect(await resultsOf(fx)).toEqual([expect.objectContaining({ outcome: 'refused', reasonCode: 'own-lane-not-rebuilt' })]);
  });

  it('settles a refused refresh as final and an unanswered refresh as retryable', async () => {
    const refused = await resumeFlow({ refresh: { outcome: 'refused', reason: 'head-moved' } });
    await seedPendingResume(refused);
    await apply(refused);
    expect(await resultsOf(refused)).toEqual([expect.objectContaining({ outcome: 'refused', reasonCode: 'base-refresh-needed' })]);

    const unknown = await resumeFlow({ refresh: { outcome: 'unknown', reason: 'git fetch did not answer' } });
    await seedPendingResume(unknown);
    await apply(unknown);
    await apply(unknown);
    // One ambiguous result however many passes, and the intent is still pending for the next pass.
    expect(await resultsOf(unknown)).toEqual([expect.objectContaining({ outcome: 'ambiguous', reasonCode: 'base-refresh-needed' })]);
    expect(unknown.refreshRequests).toHaveLength(2);
  });

  it('refuses base-refresh-needed resume when stop is pending', async () => {
    const fx = await resumeFlow();
    await seedPendingResume(fx);
    expect(
      (
        await fx.journal.append({
          ...laneRunIntentEntry(newUlid(), RUN_ID, `${RUN_ID}/stop@cli`, null, LATER),
          mode: 'graceful',
          expectedRevision: 2,
        } as LaneRunJournalEntryRecord)
      ).outcome,
    ).toBe('appended');

    expect(await apply(fx)).toEqual({ outcome: 'refused', key: RESUME_KEY, reason: 'stop-pending' });
    expect(fx.refreshRequests).toEqual([]);
    expect((await fx.repo.get(RUN_ID))?.parked).toMatchObject({ reason: 'base-refresh-needed' });
  });

  it('finishes the exit after a crash that left state ready, without refreshing again', async () => {
    const fx = await resumeFlow({ state: 'ready' });
    await seedPendingResume(fx);

    expect(await apply(fx)).toEqual({ outcome: 'resumed', to: 'ready', key: RESUME_KEY });

    expect(fx.refreshRequests).toEqual([]);
    expect((await fx.repo.get(RUN_ID))?.parked).toBeNull();
    expect(await resultsOf(fx)).toEqual([expect.objectContaining({ reasonCode: 'base-refreshed-from-main' })]);
  });
});
