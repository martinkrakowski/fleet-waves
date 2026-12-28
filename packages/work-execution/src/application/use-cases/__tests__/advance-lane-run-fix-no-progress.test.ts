/**
 * CB42: a running fix attempt with no new commit by the no-progress cap is stopped and counted
 * `seat-no-progress`; the round then falls through to the next fix seat, skipping any seat that
 * already no-op'd on this finding; restart safe. Every store is in-memory.
 */

import { describe, expect, it } from 'vitest';

import type { AttemptRecord } from '../../../domain/execution-records.js';
import { LaneRun } from '../../../domain/entities/LaneRun.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import type { LaneRunStateValue } from '../../../domain/value-objects/LaneRunState.vo.js';
import { buildLaneRunStepKey, laneRunResumeKey } from '../../../domain/lane-run-keys.js';
import {
  laneRunConductEntry,
  laneRunIntentEntry,
  laneRunResultEntry,
  type LaneRunResultReasonCode,
} from '../../../domain/lane-run-step-facts.js';
import { SeatPlan } from '../../../domain/value-objects/SeatPlan.vo.js';
import { selectSeat } from '../../../domain/seat-selection.js';
import type { ReconcileAttemptResult } from '../../ports/in/ReconcileAttemptPort.in-port.js';
import { FIX_NO_PROGRESS_CAP_DEFAULT_MINUTES, fixAttemptNoProgress, implementerSeatOf } from '../advance-lane-run/facts.js';
import type { AdvanceStepContext } from '../advance-lane-run/step-context.js';
import { laneSeatHistoryOf } from '../gather-seat-selection-facts.js';
import { PrepareFixAttemptUseCase } from '../PrepareFixAttemptUseCase.use-case.js';
import type { LaneRunAdmissionResult } from '../../ports/out/LaneRunAdmissionPort.out-port.js';
import { LaneRunRepositoryAdapter } from '../../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../../../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { AdvanceLaneRunUseCase } from '../AdvanceLaneRunUseCase.use-case.js';
import type { AdvanceLaneRunDependencies } from '../AdvanceLaneRunUseCase.use-case.js';
import { simpleDeterministicHexDigest } from '../PrepareBriefPackageUseCase.use-case.js';

const RUN_ID = 'run-01JB0000000000000000000000';
const NOW = '2026-12-16T11:59:00.000Z';
const LATER = '2026-12-16T12:00:30.000Z';
const LEASE_UNTIL = '2026-12-16T12:09:00.000Z';
const HOLDER = 'driver';
const COMMIT = 'a'.repeat(40);
const PROSE = '# brief\n';
const DEFAULT_MANIFEST_JSON = JSON.stringify({ timeLimitSeconds: 3600 });
const digestFor = (json: string): string => simpleDeterministicHexDigest(PROSE + '\n' + json);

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

/** The recorded host of a conducted attempt (KF-10/Q2a-2 invariant). */
const CONDUCTED_RUNNER = {
  kind: 'opencode' as const,
  remotePort: 4166,
  host: 'lane-alias-example',
  hostName: 'lane-host-example',
  agent: null,
  model: null,
  variant: null,
};

function attemptFixture(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: 'attempt-example-1',
    workOrderId: 'wo-example-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/tmp/opencode/wo-example-1/wt-example-1',
    baseCommit: COMMIT,
    state: 'intent-recorded',
    outcome: null,
    briefDigest: digestFor(DEFAULT_MANIFEST_JSON),
    briefPackagePath: '.lane/brief-package',
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
    runner: CONDUCTED_RUNNER,
    seatPlan: SEAT_PLAN,
    seatSelection: SEAT_SELECTION,
    stopReason: 'none',
    createdAtIso: NOW,
    updatedAtIso: NOW,
    ...overrides,
  };
}

/** A run record via the domain entity, like the decider's fixture. */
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

function activeAnswer(attempt: AttemptRecord): ReconcileAttemptResult {
  return {
    outcome: 'active',
    attempt,
    status: {
      runnerReachable: 'reachable',
      workspacePreparation: 'prepared',
      workerCommand: 'active',
      completionReceipt: null,
      artifactsCollected: false,
    },
  };
}

interface Harness {
  readonly runRepo: LaneRunRepositoryAdapter;
  readonly runJournal: LaneRunJournalAdapter;
  readonly attemptRepo: AttemptRepositoryAdapter;
  readonly executionJournal: ExecutionJournalAdapter;
  readonly admissionCalls: unknown[];
  readonly reconcileCalls: unknown[];
  readonly artifactPort: { readonly reads: number };
  readonly deps: AdvanceLaneRunDependencies;
  setManifest(json: string | null): void;
  setReconcileAnswer(answer: ReconcileAttemptResult): void;
  setAdmissionAnswer(answer: LaneRunAdmissionResult): void;
}

async function makeHarness(
  record: LaneRunRecord,
  attempts: readonly AttemptRecord[],
  options: { readonly ceiling?: number } = {},
): Promise<Harness> {
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attemptRepo = new AttemptRepositoryAdapter();
  const executionJournal = new ExecutionJournalAdapter();
  const admissionCalls: unknown[] = [];
  const reconcileCalls: unknown[] = [];
  let manifestJson: string | null = DEFAULT_MANIFEST_JSON;
  const artifactPort = {
    reads: 0,
    readBriefManifest: async () => {
      artifactPort.reads += 1;
      return manifestJson;
    },
    readBriefFile: async () => {
      artifactPort.reads += 1;
      return PROSE;
    },
    verifyArtifactManifest: async () => {
      artifactPort.reads += 1;
      return { outcome: 'missing' } as const;
    },
  };

  let reconcileAnswer: ReconcileAttemptResult = activeAnswer(attempts[attempts.length - 1] ?? attemptFixture());
  let admissionAnswer: LaneRunAdmissionResult = { outcome: 'admitted' };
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
    artifactPort,
    reconcileAttempt: {
      reconcileAttempt: async (request) => {
        reconcileCalls.push(request);
        const answer = reconcileAnswer;
        if (
          answer.outcome === 'active' ||
          answer.outcome === 'ended' ||
          answer.outcome === 'unknown' ||
          answer.outcome === 'cancelled'
        ) {
          const existing = await attemptRepo.findAttemptById(answer.attempt.id);
          await attemptRepo.saveAttempt({ ...answer.attempt, revision: (existing?.revision ?? 0) + 1 });
        }
        return answer;
      },
    },
    admission: {
      admit: async (request) => {
        admissionCalls.push(request);
        return admissionAnswer;
      },
    },
    newUlid: makeUlidMinter(),
    ...(options.ceiling !== undefined ? { perLaneCostCeiling: options.ceiling } : {}),
  };
  return {
    runRepo,
    runJournal,
    attemptRepo,
    executionJournal,
    admissionCalls,
    reconcileCalls,
    artifactPort,
    deps,
    setManifest: (json) => {
      manifestJson = json;
    },
    setReconcileAnswer: (answer) => {
      reconcileAnswer = answer;
    },
    setAdmissionAnswer: (answer) => {
      admissionAnswer = answer;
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

async function conduct(harness: Harness, state: LaneRunStateValue, nowIso: string): Promise<void> {
  const entry = laneRunConductEntry(harness.deps.newUlid(), RUN_ID, state, nowIso);
  const appended = await harness.runJournal.append(entry);
  expect(appended.outcome).toBe('appended');
}

function stepKey(parts: {
  readonly round: number;
  readonly step: 'dispatch' | 'stop' | 'gate' | 'prepare' | 'collect' | 'code-review';
  readonly seatIndex: number;
  readonly attemptOrdinal: number | null;
  readonly head12: string | null;
}): string {
  const built = buildLaneRunStepKey({
    runId: RUN_ID,
    round: parts.round,
    step: parts.step,
    seatIndex: parts.seatIndex,
    attemptOrdinal: parts.attemptOrdinal,
    head12: parts.head12,
    retry: null,
  });
  expect(built.ok).toBe(true);
  if (!built.ok) {
    throw new Error('fixture must build a step key');
  }
  return built.key;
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
  outcome: 'completed' | 'refused',
  reasonCode: LaneRunResultReasonCode,
  recordedAtIso: string,
): Promise<void> {
  const entry = laneRunResultEntry(harness.deps.newUlid(), RUN_ID, key, outcome, reasonCode, recordedAtIso);
  const appended = await harness.runJournal.append(entry);
  expect(appended.outcome).toBe('appended');
}

function dispatchIntentAndResult(harness: Harness, round: number, seatIndex: number, attemptOrdinal: number, at: string): Promise<void> {
  const key = stepKey({ round, step: 'dispatch', seatIndex, attemptOrdinal, head12: null });
  return appendIntent(harness, key, 'attempt-example-' + attemptOrdinal, at).then(() =>
    appendResult(harness, key, 'completed', 'dispatch-started', at),
  );
}


const FIX_PLAN = {
  version: 1 as const,
  'first-pass': [{ id: 'fp-1', model: 'model-example-1', tool: 'opencode' }],
  fix: [
    { id: 'fp-sonnet', model: 'model-fix-sonnet', tool: 'opencode' },
    { id: 'fp-glm', model: 'model-fix-glm', tool: 'opencode' },
    { id: 'fp-haiku', model: 'model-fix-haiku', tool: 'opencode' },
  ],
  review: [],
};

const START = '2026-12-16T12:00:00.000Z';
const BEFORE_CAP = '2026-12-16T12:04:00.000Z';
const PAST_CAP = '2026-12-16T12:06:00.000Z';
/** The cap these tests run under: the policy minimum, so every instant stays inside the run lease. */
const CAP_MINUTES = 5;
const START_HEAD = 'b'.repeat(40);

function fixSelection(seatIndex: number) {
  const seat = FIX_PLAN.fix[seatIndex];
  return { role: 'fix' as const, seatIndex, seatId: seat.id, model: seat.model, tool: 'opencode', variant: null, agent: null };
}

/** The first attempt, collected at START_HEAD: the head every fix round starts from. */
const FIRST = attemptFixture({
  id: 'attempt-example-1',
  seatPlan: FIX_PLAN,
  state: 'collected',
  artifacts: { headCommit: START_HEAD, commitsSinceBase: [START_HEAD], collectedArtifactPaths: [], notes: 'present' },
  createdAtIso: '2026-12-16T11:00:00.000Z',
  updatedAtIso: '2026-12-16T11:00:00.000Z',
});

function fixAttempt(n: number, seatIndex: number, overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return attemptFixture({
    id: 'attempt-example-' + n,
    kind: 'fix',
    fixNumber: n - 1,
    priorAttemptId: 'attempt-example-' + (n - 1),
    seatPlan: FIX_PLAN,
    seatSelection: fixSelection(seatIndex),
    state: 'running',
    createdAtIso: START,
    updatedAtIso: START,
    ...overrides,
  });
}

type Inspect = { readonly uncommittedPaths: readonly string[]; readonly untrackedPaths: readonly string[] };
const CLEAN: Inspect = { uncommittedPaths: [], untrackedPaths: [] };

function withCap(
  harness: Harness,
  checkedOutCommit: string | null,
  stops: string[],
  capMinutes: number = CAP_MINUTES,
  inspectAt: (call: number) => Inspect = () => CLEAN,
): void {
  let calls = 0;
  const deps = harness.deps as { -readonly [K in keyof AdvanceLaneRunDependencies]: AdvanceLaneRunDependencies[K] };
  deps.worktreeInspect = {
    inspectWorktree: async () => {
      if (checkedOutCommit === null) {
        throw new Error('unreadable');
      }
      calls += 1;
      return { ...inspectAt(calls), checkedOutCommit } as never;
    },
  };
  deps.stopAttempt = {
    stopAttempt: async (request) => {
      stops.push(request.attemptId);
      const existing = await harness.attemptRepo.findAttemptById(request.attemptId);
      const cancelled = { ...(existing as AttemptRecord), state: 'cancelled' as const, revision: ((existing as AttemptRecord).revision ?? 0) + 1 };
      await harness.attemptRepo.saveAttempt(cancelled);
      return {
        outcome: 'terminated',
        attempt: cancelled,
        receipt: { attemptId: request.attemptId, sessionId: 's', endedAtIso: PAST_CAP, authoritative: true, exitStatus: 1, stoppedByRequest: true },
        capacityReleased: true,
      } as never;
    },
  };
  deps.fixNoProgressCapMinutes = capMinutes;
}

async function runningFixHarness(seatIndex: number): Promise<Harness> {
  const fix = fixAttempt(2, seatIndex);
  const harness = await makeHarness(
    runRecord({ round: 1, attemptIds: ['attempt-example-1', 'attempt-example-2'], cursors: { 'first-pass': 0, fix: seatIndex, review: null } }),
    [FIRST, fix],
  );
  await conduct(harness, 'running', START);
  await dispatchIntentAndResult(harness, 1, seatIndex, 2, START);
  return harness;
}

/** The recorded host of a conducted agy attempt, the counterpart of `CONDUCTED_RUNNER`. */
const AGY_CONDUCTED_RUNNER = { ...CONDUCTED_RUNNER, kind: 'agy' as const };

/** The running fix harness with the second attempt's record overridden. */
async function runningFixHarnessWith(overrides: Record<string, unknown>): Promise<Harness> {
  const fix = fixAttempt(2, 1, overrides as Partial<AttemptRecord>);
  const harness = await makeHarness(
    runRecord({ round: 1, attemptIds: ['attempt-example-1', 'attempt-example-2'], cursors: { 'first-pass': 0, fix: 1, review: null } }),
    [FIRST, fix],
  );
  await conduct(harness, 'running', START);
  await dispatchIntentAndResult(harness, 1, 1, 2, START);
  return harness;
}

function stopEntries(entries: readonly { readonly kind: string; readonly reasonCode?: string | null; readonly detail?: string | null; readonly key: string | null }[]) {
  return entries.filter((entry) => entry.kind === 'result' && entry.key?.includes('/stop'));
}

describe('CB42: the no-progress cap on a running fix attempt', () => {
  it('defaults to 25 minutes when the policy names none', () => {
    expect(FIX_NO_PROGRESS_CAP_DEFAULT_MINUTES).toBe(25);
  });

  it('stops a fix attempt with no new commit past the cap and journals seat-no-progress', async () => {
    const harness = await runningFixHarness(1);
    const stops: string[] = [];
    withCap(harness, START_HEAD, stops);
    const result = await advance(harness, { nowIso: PAST_CAP });
    expect(result).toMatchObject({ outcome: 'acted', step: 'stop', result: 'completed', reasonCode: 'stop-timeout' });
    expect(stops).toEqual(['attempt-example-2']);
    expect(stopEntries(await harness.runJournal.listForRun(RUN_ID))).toEqual([
      expect.objectContaining({ reasonCode: 'stop-timeout', detail: 'seat-no-progress' }),
    ]);
  });

  it('does not stop before the cap, or when the worktree holds a new commit, or when it cannot be read', async () => {
    const early = await runningFixHarness(1);
    const earlyStops: string[] = [];
    withCap(early, START_HEAD, earlyStops);
    expect(await advance(early, { nowIso: BEFORE_CAP })).toEqual({ outcome: 'waiting', reason: 'lane-running' });

    const progressed = await runningFixHarness(1);
    const progressStops: string[] = [];
    withCap(progressed, 'c'.repeat(40), progressStops);
    expect(await advance(progressed, { nowIso: PAST_CAP })).toEqual({ outcome: 'waiting', reason: 'lane-running' });

    const unreadable = await runningFixHarness(1);
    const unreadableStops: string[] = [];
    withCap(unreadable, null, unreadableStops);
    expect(await advance(unreadable, { nowIso: PAST_CAP })).toEqual({ outcome: 'waiting', reason: 'lane-running' });
    expect([...earlyStops, ...progressStops, ...unreadableStops]).toEqual([]);
  });

  describe('SHA-256 commit ids', () => {
    const HEAD_256 = 'b'.repeat(64);

    async function sha256Harness(startHead: string): Promise<Harness> {
      const first = { ...FIRST, artifacts: { ...FIRST.artifacts!, headCommit: startHead, commitsSinceBase: [startHead] } };
      const harness = await makeHarness(
        runRecord({ round: 1, attemptIds: ['attempt-example-1', 'attempt-example-2'], cursors: { 'first-pass': 0, fix: 1, review: null } }),
        [first, fixAttempt(2, 1)],
      );
      await conduct(harness, 'running', START);
      await dispatchIntentAndResult(harness, 1, 1, 2, START);
      return harness;
    }

    it('stops a clean fix attempt still at a 64-hex start head', async () => {
      const harness = await sha256Harness(HEAD_256);
      const stops: string[] = [];
      withCap(harness, HEAD_256, stops);
      expect(await advance(harness, { nowIso: PAST_CAP })).toMatchObject({ outcome: 'acted', step: 'stop', reasonCode: 'stop-timeout' });
      expect(stops).toEqual(['attempt-example-2']);
    });

    it('reads progress, or any doubt, as no stop: moved head, mixed id lengths, malformed ids', async () => {
      const cases: ReadonlyArray<readonly [string, string]> = [
        [HEAD_256, 'c'.repeat(64)],
        [HEAD_256, 'b'.repeat(40)],
        ['b'.repeat(40), HEAD_256],
        ['b'.repeat(63), 'b'.repeat(63)],
        ['b'.repeat(65), 'b'.repeat(65)],
        ['B'.repeat(64), 'B'.repeat(64)],
      ];
      const stops: string[] = [];
      for (const [startHead, checkedOut] of cases) {
        const harness = await sha256Harness(startHead);
        withCap(harness, checkedOut, stops);
        expect(await advance(harness, { nowIso: PAST_CAP }), startHead.length + '/' + checkedOut.length).toEqual({ outcome: 'waiting', reason: 'lane-running' });
      }
      expect(stops).toEqual([]);
    });
  });

  it('never stops an edit-only seat that has uncommitted work, tracked or untracked', async () => {
    for (const dirty of [
      { uncommittedPaths: ['src/a.ts'], untrackedPaths: [] },
      { uncommittedPaths: [], untrackedPaths: ['src/new.ts'] },
    ]) {
      const harness = await runningFixHarness(1);
      const stops: string[] = [];
      withCap(harness, START_HEAD, stops, CAP_MINUTES, () => dirty);
      expect(await advance(harness, { nowIso: PAST_CAP })).toEqual({ outcome: 'waiting', reason: 'lane-running' });
      expect(stops).toEqual([]);
    }
  });

  it('re-reads the worktree before stopping: an edit landing after the decision read means no stop and no label', async () => {
    const harness = await runningFixHarness(1);
    const stops: string[] = [];
    // The first read (the decision) is clean; the re-read just before the stop sees an edit.
    withCap(harness, START_HEAD, stops, CAP_MINUTES, (call) => (call === 1 ? CLEAN : { uncommittedPaths: ['src/a.ts'], untrackedPaths: [] }));
    expect(await advance(harness, { nowIso: PAST_CAP })).toEqual({ outcome: 'waiting', reason: 'lane-running' });
    expect(stops).toEqual([]);
    expect(stopEntries(await harness.runJournal.listForRun(RUN_ID))).toEqual([]);
  });

  it('does not label a stop seat-no-progress when an edit lands between the stop and the label read', async () => {
    const harness = await runningFixHarness(1);
    const stops: string[] = [];
    withCap(harness, START_HEAD, stops, CAP_MINUTES, (call) => (call <= 2 ? CLEAN : { uncommittedPaths: ['src/a.ts'], untrackedPaths: [] }));
    expect(await advance(harness, { nowIso: PAST_CAP })).toMatchObject({ outcome: 'acted', step: 'stop' });
    expect(stops).toEqual(['attempt-example-2']);
    expect(stopEntries(await harness.runJournal.listForRun(RUN_ID))).toEqual([
      expect.objectContaining({ reasonCode: 'stop-timeout', detail: null }),
    ]);
  });

  it('honours the policy cap and never applies to a first-pass attempt', async () => {
    const tight = await runningFixHarness(1);
    const stops: string[] = [];
    withCap(tight, START_HEAD, stops, 3);
    expect(await advance(tight, { nowIso: BEFORE_CAP })).toMatchObject({ outcome: 'acted', step: 'stop' });

    const firstPass = await makeHarness(runRecord(), [attemptFixture({ state: 'running', createdAtIso: START })]);
    await conduct(firstPass, 'running', START);
    await dispatchIntentAndResult(firstPass, 0, 0, 1, START);
    withCap(firstPass, START_HEAD, []);
    expect(await advance(firstPass, { nowIso: PAST_CAP })).toEqual({ outcome: 'waiting', reason: 'lane-running' });
  });

  it('is restart safe: a crash after the stop intent still records seat-no-progress when the stop is reconciled', async () => {
    const harness = await runningFixHarness(1);
    const stops: string[] = [];
    withCap(harness, START_HEAD, stops);
    // The stop intent was written and the process died before the stop and its result.
    const stopKey = stepKey({ round: 1, step: 'stop', seatIndex: 1, attemptOrdinal: null, head12: null });
    await appendIntent(harness, stopKey, null, PAST_CAP);
    const cancelled = { ...(await harness.attemptRepo.findAttemptById('attempt-example-2')) as AttemptRecord, state: 'cancelled' as const };
    await harness.attemptRepo.saveAttempt({ ...cancelled, revision: (cancelled.revision ?? 0) + 1 });
    const result = await advance(harness, { nowIso: PAST_CAP });
    expect(result).toMatchObject({ outcome: 'acted', step: 'stop', reasonCode: 'stop-timeout' });
    expect(stops).toEqual([]);
    expect(stopEntries(await harness.runJournal.listForRun(RUN_ID))).toEqual([
      expect.objectContaining({ reasonCode: 'stop-timeout', detail: 'seat-no-progress' }),
    ]);
    // A fresh use case over the same stores reads the same journal: the seat stays skipped.
    const fresh = await harness.runJournal.listForRun(RUN_ID);
    const record = (await harness.runRepo.get(RUN_ID)) as LaneRunRecord;
    const attempts = [FIRST, fixAttempt(2, 1, { state: 'cancelled' })];
    expect(implementerSeatOf(record, 'seat-failed', fresh, attempts, (l, r) => l === r)).toEqual({ ok: true, seatIndex: 2 });
  });

  it('never stops a fix attempt that runs as its own job for a clean worktree and reads no worktree', async () => {
    const harness = await runningFixHarnessWith({
      runner: AGY_CONDUCTED_RUNNER,
      sessionId: 'agy-job-attempt-example-2-r0',
      dispatchRevision: 0,
    });
    const stops: string[] = [];
    let reads = 0;
    withCap(harness, START_HEAD, stops, CAP_MINUTES, () => {
      reads += 1;
      return CLEAN;
    });
    expect(await advance(harness, { nowIso: PAST_CAP })).toEqual({ outcome: 'waiting', reason: 'lane-running' });
    expect(stops).toEqual([]);
    expect(reads).toBe(0);
  });

  it('labels a stopped job attempt as a plain time limit, not as no progress', async () => {
    const harness = await runningFixHarnessWith({
      runner: AGY_CONDUCTED_RUNNER,
      sessionId: 'agy-job-attempt-example-2-r0',
      dispatchRevision: 0,
    });
    const stops: string[] = [];
    withCap(harness, START_HEAD, stops);
    // The attempt was stopped by its time limit and the stop intent was written; the
    // label read must not call a lane that works on a copy no-progress.
    const stopKey = stepKey({ round: 1, step: 'stop', seatIndex: 1, attemptOrdinal: null, head12: null });
    await appendIntent(harness, stopKey, null, PAST_CAP);
    const cancelled = { ...(await harness.attemptRepo.findAttemptById('attempt-example-2')) as AttemptRecord, state: 'cancelled' as const };
    await harness.attemptRepo.saveAttempt({ ...cancelled, revision: (cancelled.revision ?? 0) + 1 });
    const result = await advance(harness, { nowIso: PAST_CAP });
    expect(result).toMatchObject({ outcome: 'acted', step: 'stop', reasonCode: 'stop-timeout' });
    expect(stopEntries(await harness.runJournal.listForRun(RUN_ID))).toEqual([
      expect.objectContaining({ reasonCode: 'stop-timeout', detail: null }),
    ]);
  });

  it('still stops an agy fix attempt at the cap when its session is not its own job', async () => {
    // The store refuses a wrong-type dispatch number, so every stored record here is well-formed;
    // the wrong-type cases are pinned against the pure reader below.
    for (const overrides of [
      { runner: AGY_CONDUCTED_RUNNER, sessionId: 'agy-attempt-example-2', dispatchRevision: 0 },
      { runner: AGY_CONDUCTED_RUNNER, sessionId: 'agy-job-attempt-example-2-r1', dispatchRevision: 0 },
      { runner: AGY_CONDUCTED_RUNNER, sessionId: null, dispatchRevision: 0 },
    ]) {
      const harness = await runningFixHarnessWith(overrides);
      const stops: string[] = [];
      withCap(harness, START_HEAD, stops);
      const result = await advance(harness, { nowIso: PAST_CAP });
      expect(result, JSON.stringify(overrides)).toMatchObject({ outcome: 'acted', step: 'stop', reasonCode: 'stop-timeout' });
      expect(stops, JSON.stringify(overrides)).toEqual(['attempt-example-2']);
      expect(stopEntries(await harness.runJournal.listForRun(RUN_ID))).toEqual([
        expect.objectContaining({ reasonCode: 'stop-timeout', detail: 'seat-no-progress' }),
      ]);
    }
  });

  it('gives no job id for a missing, null or wrong-type session id or dispatch number, so the cap applies as today', async () => {
    // Pinned against the reader itself: the store would refuse some of these records
    // before they were saved, and a record that reaches the reader decoded gives no
    // job id for them, a typed false, never a named error.
    const ctx = {
      deps: {
        fixNoProgressCapMinutes: CAP_MINUTES,
        isProxy: () => false,
        worktreeInspect: {
          inspectWorktree: async () => ({ checkedOutCommit: START_HEAD, uncommittedPaths: [], untrackedPaths: [] }),
        },
      },
    } as never as AdvanceStepContext;
    const anchorMs = Date.parse(START);
    for (const wrong of [
      { sessionId: 'agy-job-attempt-example-2-r0', dispatchRevision: '0' },
      { sessionId: 'agy-job-attempt-example-2-r0', dispatchRevision: null },
      { sessionId: 'agy-job-attempt-example-2-r0', dispatchRevision: 1.5 },
      { sessionId: 'agy-job-attempt-example-2-r0' },
      { sessionId: ['agy-job-attempt-example-2-r0'], dispatchRevision: 0 },
      { sessionId: { 0: 'agy-job-attempt-example-2-r0', length: 1 }, dispatchRevision: 0 },
    ]) {
      const latest = fixAttempt(2, 1, { runner: AGY_CONDUCTED_RUNNER, ...wrong } as Partial<AttemptRecord>);
      expect(await fixAttemptNoProgress(ctx, latest, FIRST, anchorMs, PAST_CAP), JSON.stringify(wrong)).toBe(true);
    }
    const own = fixAttempt(2, 1, { runner: AGY_CONDUCTED_RUNNER, sessionId: 'agy-job-attempt-example-2-r0', dispatchRevision: 0 });
    expect(await fixAttemptNoProgress(ctx, own, FIRST, anchorMs, PAST_CAP)).toBe(false);
  });

  it('still stops an opencode fix attempt at the cap beside the job rule', async () => {
    const harness = await runningFixHarnessWith({ sessionId: 'session-oc', dispatchRevision: 0 });
    const stops: string[] = [];
    withCap(harness, START_HEAD, stops);
    const result = await advance(harness, { nowIso: PAST_CAP });
    expect(result).toMatchObject({ outcome: 'acted', step: 'stop', result: 'completed', reasonCode: 'stop-timeout' });
    expect(stops).toEqual(['attempt-example-2']);
    expect(stopEntries(await harness.runJournal.listForRun(RUN_ID))).toEqual([
      expect.objectContaining({ reasonCode: 'stop-timeout', detail: 'seat-no-progress' }),
    ]);
  });
});

describe('CB42: the fix chain walks to the next seat and skips a seat that no-op\'d', () => {
  const same = (l: string, r: string): boolean => l === r;

  function noProgressEntries(round: number, seatIndex: number, ordinal: number) {
    const mint = makeUlidMinter();
    const stopKey = stepKey({ round, step: 'stop', seatIndex, attemptOrdinal: null, head12: null });
    const dispatchKey = stepKey({ round, step: 'dispatch', seatIndex, attemptOrdinal: ordinal, head12: null });
    return [
      laneRunIntentEntry(mint(), RUN_ID, dispatchKey, 'attempt-example-' + ordinal, START),
      laneRunResultEntry(mint(), RUN_ID, dispatchKey, 'completed', 'dispatch-started', START),
      laneRunIntentEntry(mint(), RUN_ID, stopKey, null, PAST_CAP),
      laneRunResultEntry(mint(), RUN_ID, stopKey, 'completed', 'stop-timeout', PAST_CAP, 'seat-no-progress'),
    ];
  }

  const record = (): LaneRunRecord => runRecord({ round: 1, attemptIds: ['attempt-example-1', 'attempt-example-2', 'attempt-example-3'] });

  it('moves from fp-sonnet to fp-glm after the first seat no-op\'d', () => {
    const attempts = [FIRST, fixAttempt(2, 0, { state: 'cancelled' })];
    const entries = noProgressEntries(1, 0, 2);
    expect(implementerSeatOf(record(), 'seat-failed', entries, attempts, same)).toEqual({ ok: true, seatIndex: 1 });
  });

  it('skips a seat that no-op\'d earlier in this round even when the cursor wraps back to it', () => {
    // fp-haiku (index 2) no-op'd by collecting no commit; fp-sonnet (index 0) was stopped at the cap.
    // The cursor sits after haiku and would wrap to sonnet; both are skipped, so glm is next.
    const sonnet = fixAttempt(2, 0, { state: 'cancelled', createdAtIso: '2026-12-16T12:00:00.000Z' });
    const haiku = fixAttempt(3, 2, { state: 'collected', stopReason: 'no-commit', createdAtIso: '2026-12-16T12:30:00.000Z', artifacts: { headCommit: START_HEAD, commitsSinceBase: [], collectedArtifactPaths: [], notes: 'present' } });
    const entries = [...noProgressEntries(1, 0, 2), ...noProgressEntries(1, 2, 3).slice(0, 2)];
    expect(implementerSeatOf(record(), 'seat-failed', entries, [FIRST, sonnet, haiku], same)).toEqual({ ok: true, seatIndex: 1 });
  });

  it('reads no seat once every fix seat has no-op\'d this round', () => {
    const attempts = [
      FIRST,
      fixAttempt(2, 0, { state: 'cancelled', createdAtIso: '2026-12-16T12:00:00.000Z' }),
      fixAttempt(3, 1, { state: 'cancelled', createdAtIso: '2026-12-16T12:30:00.000Z' }),
      fixAttempt(4, 2, { state: 'collected', stopReason: 'no-commit', createdAtIso: '2026-12-16T13:00:00.000Z', artifacts: { headCommit: START_HEAD, commitsSinceBase: [], collectedArtifactPaths: [], notes: 'present' } }),
    ];
    const entries = [...noProgressEntries(1, 0, 2), ...noProgressEntries(1, 1, 3), ...noProgressEntries(1, 2, 4).slice(0, 2)];
    expect(implementerSeatOf(
      runRecord({ round: 1, attemptIds: ['attempt-example-1', 'attempt-example-2', 'attempt-example-3', 'attempt-example-4'] }),
      'seat-failed', entries, attempts, same,
    )).toEqual({ ok: false });
  });

  it('does not carry a no-op seat into a later round: a new finding gets the full chain', () => {
    // Round 1: haiku (2) then glm (1) both collected no commit; round 1 moves on to sonnet (0). The cursor
    // sits on glm, so the next seat in round 2 is haiku. Haiku no-op'd in round 1, but in round 2 it is a fresh finding: haiku is
    // chosen. A filter that leaked across rounds would skip it and wrap to sonnet (0).
    const noCommit = { headCommit: START_HEAD, commitsSinceBase: [], collectedArtifactPaths: [], notes: 'present' as const };
    const haiku = fixAttempt(2, 2, { state: 'collected', stopReason: 'no-commit', createdAtIso: '2026-12-16T12:00:00.000Z', artifacts: noCommit });
    const glm = fixAttempt(3, 1, { state: 'collected', stopReason: 'no-commit', createdAtIso: '2026-12-16T12:30:00.000Z', artifacts: noCommit });
    const entries = [...noProgressEntries(1, 2, 2).slice(0, 2), ...noProgressEntries(1, 1, 3).slice(0, 2)];
    const ids = ['attempt-example-1', 'attempt-example-2', 'attempt-example-3'];
    expect(implementerSeatOf(runRecord({ round: 1, attemptIds: ids }), 'seat-failed', entries, [FIRST, haiku, glm], same))
      .toEqual({ ok: true, seatIndex: 0 });
    const round2 = runRecord({ round: 2, attemptIds: ids });
    expect(implementerSeatOf(round2, 'seat-failed', entries, [FIRST, haiku, glm], same)).toEqual({ ok: true, seatIndex: 2 });
  });

  it('does not leak round 1 no-op exclusions into round 2 while state is still fixing (pre-dispatch round increment)', () => {
    const noCommit = { headCommit: START_HEAD, commitsSinceBase: [], collectedArtifactPaths: [], notes: 'present' as const };
    const sonnetNoProgress = fixAttempt(2, 0, { state: 'cancelled', createdAtIso: '2026-12-16T12:00:00.000Z' });
    const glmDoneR1 = fixAttempt(3, 1, { state: 'collected', createdAtIso: '2026-12-16T12:30:00.000Z', artifacts: noCommit });
    // cursor is at haiku (2) on entering R2, or simulate wrap: sonnet (0) was stopped with seat-no-progress in R1
    // and glm (1) was stopped with no-commit in R1; R1 attempt 3 collected a commit on haiku (2) -> cursor on 2 -> next is 0 (sonnet).
    const r1HaikuSuccess = fixAttempt(4, 2, {
      state: 'collected',
      createdAtIso: '2026-12-16T13:00:00.000Z',
      artifacts: { headCommit: 'c'.repeat(40), commitsSinceBase: ['c'.repeat(40)], collectedArtifactPaths: [], notes: 'present' },
    });
    const entries = [...noProgressEntries(1, 0, 2), ...noProgressEntries(1, 1, 3).slice(0, 2), ...noProgressEntries(1, 2, 4).slice(0, 2)];
    const enteringR2 = runRecord({ round: 1, attemptIds: ['attempt-example-1', 'attempt-example-2', 'attempt-example-3', 'attempt-example-4'] });
    expect(implementerSeatOf(enteringR2, 'fixing', entries, [FIRST, sonnetNoProgress, glmDoneR1, r1HaikuSuccess], same)).toEqual({
      ok: true,
      seatIndex: 0,
    });
  });

  it('does not permanently ban a model stopped at seat-no-progress from later rounds', () => {
    const sonnetCapStopped = fixAttempt(2, 0, { state: 'cancelled', createdAtIso: '2026-12-16T12:00:00.000Z' });
    const glmFix = fixAttempt(3, 1, {
      state: 'collected',
      createdAtIso: '2026-12-16T12:30:00.000Z',
      artifacts: { headCommit: 'c'.repeat(40), commitsSinceBase: ['c'.repeat(40)], collectedArtifactPaths: [], notes: 'present' },
    });
    const entries = [...noProgressEntries(1, 0, 2), ...noProgressEntries(1, 1, 3).slice(0, 2)];
    const history = laneSeatHistoryOf([FIRST, sonnetCapStopped, glmFix], entries, RUN_ID);
    expect(history[1]?.stopReason).not.toBe('timeout');
    const plan = SeatPlan.create(FIX_PLAN).value!;
    // Cursor is at glm (1), next is haiku (2); after haiku no-ops in R2, sonnet (0) must still be eligible in R2.
    const haikuR2 = fixAttempt(4, 2, { state: 'collected', stopReason: 'no-commit', createdAtIso: '2026-12-16T13:00:00.000Z', artifacts: { headCommit: 'c'.repeat(40), commitsSinceBase: [], collectedArtifactPaths: [], notes: 'present' } });
    const selected = selectSeat({
      plan,
      role: 'fix',
      history: laneSeatHistoryOf([FIRST, sonnetCapStopped, glmFix, haikuR2], [...entries, ...noProgressEntries(2, 2, 4).slice(0, 2)], RUN_ID),
      noOpSeatIndexes: [2],
    });
    expect(selected).toMatchObject({ ok: true, seatIndex: 0 });
  });

  it('forwards noOpSeatIndexes through PrepareFixAttemptUseCase so a cap-stopped seat is skipped', async () => {
    const plan = {
      version: 1 as const,
      'first-pass': FIX_PLAN['first-pass'],
      fix: FIX_PLAN.fix,
      review: [],
    };
    const sonnetAttempt = fixAttempt(2, 0, { seatPlan: plan, state: 'cancelled', createdAtIso: '2026-12-16T12:00:00.000Z' });
    const haikuAttempt = fixAttempt(3, 2, {
      seatPlan: plan,
      state: 'collected',
      stopReason: 'no-commit',
      createdAtIso: '2026-12-16T12:30:00.000Z',
      artifacts: { headCommit: START_HEAD, commitsSinceBase: [], collectedArtifactPaths: [], notes: 'present' },
    });
    const repo = new AttemptRepositoryAdapter();
    await repo.saveAttempt({ ...FIRST, seatPlan: plan });
    await repo.saveAttempt(sonnetAttempt);
    await repo.saveAttempt(haikuAttempt);
    const useCase = new PrepareFixAttemptUseCase({ attemptRepo: repo });
    // Cursor sits after haiku (2) -> wraps to sonnet (0); skipping sonnet via noOpSeatIndexes chooses glm (1).
    const prepared = await useCase.prepareFixAttempt({
      fixAttemptId: 'attempt-example-4',
      workOrderId: 'wo-example-1',
      priorAttemptId: 'attempt-example-3',
      numberedFixes: ['1. Address finding'],
      noOpSeatIndexes: [0],
      nowIso: PAST_CAP,
    });
    expect(prepared.outcome).toBe('prepared');
    if (prepared.outcome === 'prepared') {
      expect(prepared.attempt.seatSelection?.seatIndex).toBe(1);
    }
    const invalid = await useCase.prepareFixAttempt({
      fixAttemptId: 'attempt-example-5',
      workOrderId: 'wo-example-1',
      priorAttemptId: 'attempt-example-3',
      numberedFixes: ['1. Address finding'],
      noOpSeatIndexes: [-1] as unknown as readonly number[],
      nowIso: PAST_CAP,
    });
    expect(invalid).toEqual({ outcome: 'refused', reason: 'noOpSeatIndexes must be an array of non-negative integers' });
  });

  it('marks free-seat-barred fix blocks as transient while genuinely spent fix chains stay non-transient', () => {
    const entries = [...noProgressEntries(1, 0, 2).slice(0, 2)];
    const onlySonnetUsed = [FIRST, fixAttempt(2, 0, { state: 'cancelled', createdAtIso: '2026-12-16T12:00:00.000Z' })];
    const barBlocked = implementerSeatOf(
      runRecord({ round: 1, attemptIds: ['attempt-example-1', 'attempt-example-2'] }),
      'seat-failed',
      entries,
      onlySonnetUsed,
      same,
      ['fp-sonnet', 'fp-glm', 'fp-haiku'],
    );
    expect(barBlocked).toEqual({ ok: false, transient: true });

    const allSpent = [
      FIRST,
      fixAttempt(2, 0, { state: 'cancelled', createdAtIso: '2026-12-16T12:00:00.000Z' }),
      fixAttempt(3, 1, { state: 'cancelled', createdAtIso: '2026-12-16T12:30:00.000Z' }),
      fixAttempt(4, 2, { state: 'cancelled', createdAtIso: '2026-12-16T13:00:00.000Z' }),
    ];
    const allEntries = [...noProgressEntries(1, 0, 2), ...noProgressEntries(1, 1, 3), ...noProgressEntries(1, 2, 4)];
    const spentResult = implementerSeatOf(
      runRecord({ round: 1, attemptIds: ['attempt-example-1', 'attempt-example-2', 'attempt-example-3', 'attempt-example-4'] }),
      'seat-failed',
      allEntries,
      allSpent,
      same,
    );
    expect(spentResult).toEqual({ ok: false });
  });
});

describe('CB53: a fix chain tries each seat at most once per round', () => {
  const same = (l: string, r: string): boolean => l === r;
  const unavailable = (n: number, seatIndex: number, plan: typeof FIX_PLAN = FIX_PLAN): AttemptRecord =>
    fixAttempt(n, seatIndex, {
      seatPlan: plan,
      state: 'cancelled',
      stopReason: 'runner-unavailable',
      createdAtIso: '2026-12-16T12:' + String(10 + n) + ':00.000Z',
    });
  /**
   * The dispatch intent of attempt `n` and its refused result carrying `token`, the detail the
   * production advance journals for a runner refusal (`next-seat-<outcome>-<index|none>`).
   */
  function placed(round: number, seatIndex: number, n: number, token: string | null = null) {
    const mint = makeUlidMinter();
    const key = stepKey({ round, step: 'dispatch', seatIndex, attemptOrdinal: n, head12: null });
    return [
      laneRunIntentEntry(mint(), RUN_ID, key, 'attempt-example-' + n, START),
      laneRunResultEntry(mint(), RUN_ID, key, 'refused', 'runner-refused', START, token),
    ];
  }
  const ids = (count: number): string[] => Array.from({ length: Math.max(count, round2Ids) }, (_, i) => 'attempt-example-' + String(i + 1));
  const round2Ids = 3;
  const single = { ...FIX_PLAN, fix: [FIX_PLAN.fix[0]] };

  it('follows the recorded advance to the next seat after a runner-unavailable cancellation', () => {
    const entries = placed(1, 0, 2, 'next-seat-provider-error-1');
    expect(implementerSeatOf(runRecord({ round: 1, attemptIds: ids(2) }), 'seat-failed', entries, [FIRST, unavailable(2, 0)], same))
      .toEqual({ ok: true, seatIndex: 1 });
  });

  it('the cursor starts at seat 1: with seats 1 and 2 refused, seat 0 is tried once, then the round is spent', () => {
    // Round 1 used seat 0, so the round-2 cursor starts at seat 1.
    const round1 = fixAttempt(2, 0, { state: 'collected', createdAtIso: '2026-12-16T12:00:00.000Z' });
    const a3 = unavailable(3, 1);
    const a4 = unavailable(4, 2);
    const a5 = unavailable(5, 0);
    const base = [...placed(1, 0, 2), ...placed(2, 1, 3, 'next-seat-provider-error-2')];
    const record = (count: number) => runRecord({ round: 2, attemptIds: ids(count) });
    expect(implementerSeatOf(record(3), 'seat-failed', base, [FIRST, round1, a3], same)).toEqual({ ok: true, seatIndex: 2 });
    // Seat 2 refused: the walk wraps to seat 0, which this round has not tried.
    const afterTwo = [...base, ...placed(2, 2, 4, 'next-seat-provider-error-0')];
    expect(implementerSeatOf(record(4), 'seat-failed', afterTwo, [FIRST, round1, a3, a4], same)).toEqual({ ok: true, seatIndex: 0 });
    // Seat 0 refused too: every seat is spent, by transient failures only.
    const afterThree = [...afterTwo, ...placed(2, 0, 5, 'next-seat-provider-error-none')];
    expect(implementerSeatOf(record(5), 'seat-failed', afterThree, [FIRST, round1, a3, a4, a5], same))
      .toEqual({ ok: false, transient: true });
  });

  it('without a recorded advance, the history walk also skips every seat the round spent', () => {
    const entries = [...placed(1, 0, 2), ...placed(1, 1, 3), ...placed(1, 2, 4)];
    const attempts = [FIRST, unavailable(2, 0), unavailable(3, 1), unavailable(4, 2)];
    expect(implementerSeatOf(runRecord({ round: 1, attemptIds: ids(4) }), 'seat-failed', entries, attempts, same))
      .toEqual({ ok: false, transient: true });
  });

  it('a lone fix seat refused runner-unavailable is not re-picked (the PB2B1A pattern), and is transient', () => {
    const first = { ...FIRST, seatPlan: single };
    const attempts = [first, unavailable(2, 0, single)];
    for (const state of ['seat-failed', 'fixing'] as const) {
      expect(implementerSeatOf(runRecord({ round: 1, attemptIds: ids(2) }), state, placed(1, 0, 2), attempts, same))
        .toEqual({ ok: false, transient: true });
    }
  });

  it('a resume clears the round\'s transient spent set and its exhausted advance; a later round starts afresh', () => {
    const first = { ...FIRST, seatPlan: single };
    const attempts = [first, unavailable(2, 0, single)];
    const exhausted = placed(1, 0, 2, 'next-seat-provider-error-none');
    const resumeKey = laneRunResumeKey(RUN_ID, 1, 'web');
    if (!resumeKey.ok) {
      throw new Error('fixture must build a resume key');
    }
    const resumed = [...exhausted, laneRunIntentEntry('01JB00000000000000000000ff', RUN_ID, resumeKey.key, null, PAST_CAP)];
    expect(implementerSeatOf(runRecord({ round: 1, attemptIds: ids(2) }), 'seat-failed', exhausted, attempts, same))
      .toEqual({ ok: false, transient: true });
    expect(implementerSeatOf(runRecord({ round: 1, attemptIds: ids(2) }), 'seat-failed', resumed, attempts, same))
      .toEqual({ ok: true, seatIndex: 0 });
    expect(implementerSeatOf(runRecord({ round: 2, attemptIds: ids(3) }), 'seat-failed', exhausted, attempts, same))
      .toEqual({ ok: true, seatIndex: 0 });
  });

  it('an exhaustion that includes a no-commit attempt is not transient (fix-seats-exhausted)', () => {
    const noCommit = fixAttempt(3, 1, {
      state: 'collected', stopReason: 'no-commit', createdAtIso: '2026-12-16T12:40:00.000Z',
      artifacts: { headCommit: START_HEAD, commitsSinceBase: [], collectedArtifactPaths: [], notes: 'present' },
    });
    const entries = [...placed(1, 0, 2), ...placed(1, 1, 3, 'next-seat-provider-error-none')];
    expect(implementerSeatOf(runRecord({ round: 1, attemptIds: ids(3) }), 'seat-failed', entries,
      [FIRST, unavailable(2, 0, FIX_PLAN), noCommit], same)).toEqual({ ok: false });
  });
});
