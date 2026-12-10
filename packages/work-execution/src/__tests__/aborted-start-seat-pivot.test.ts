/**
 * An aborted empty-status start is a seat failure, never an uncertain start.
 * The launcher prints `aborted the session <id>` even when its abort curl
 * failed, so that line is only a confirmation together with `--status` exit 0
 * (nothing running). Every other shape stays `unknown` and reconciles. The
 * adapter, the dispatch use case and the prepare-dispatch pivot are driven
 * with in-memory fakes and a scripted launcher; no subprocess is spawned.
 */

import { describe, expect, it } from 'vitest';

import type { AttemptRecord } from '../domain/execution-records.js';
import type { LaneRunRecord } from '../domain/lane-run-records.js';
import { LaneRun } from '../domain/entities/LaneRun.js';
import type { LaneRunStateValue } from '../domain/value-objects/LaneRunState.vo.js';
import { laneRunConductEntry } from '../domain/lane-run-step-facts.js';
import type { ActionJournalEntryRecord, CapacityReservationRecord, WorkOrderRecord } from '../domain/execution-records.js';
import type { StartRunnerSessionRequest, RunnerIsolationCapabilities } from '../application/ports/out/ExecutionRunnerPort.out-port.js';
import type { DispatchAttemptRequest, DispatchAttemptResult } from '../application/ports/in/DispatchAttemptPort.in-port.js';
import { AdvanceLaneRunUseCase } from '../application/use-cases/AdvanceLaneRunUseCase.use-case.js';
import type { AdvanceLaneRunDependencies } from '../application/use-cases/AdvanceLaneRunUseCase.use-case.js';
import { DispatchAttemptUseCase } from '../application/use-cases/DispatchAttemptUseCase.use-case.js';
import { simpleDeterministicHexDigest } from '../application/use-cases/PrepareBriefPackageUseCase.use-case.js';
import { LaneRunRepositoryAdapter } from '../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../infrastructure/adapters/LaneRunJournalAdapter.adapter.js';
import { AttemptRepositoryAdapter } from '../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionRunnerAdapter } from '../infrastructure/adapters/ExecutionRunnerAdapter.adapter.js';
import type { SubprocessResult, SubprocessRunner } from '../infrastructure/adapters/ExecutionRunnerAdapter.adapter.js';

const NOW = '2026-10-27T10:00:00.000Z';
const LATER = '2026-10-27T10:01:00.000Z';
const LEASE_UNTIL = '2026-10-27T10:05:00.000Z';
const HOLDER = 'driver';
const RUN_ID = 'run-01JB0000000000000000000000';
const COMMIT = 'a'.repeat(40);
const WORKTREE = '/tmp/fleet-test-worktree';
const BRIEF_PATH = WORKTREE + '/.lane/brief.md';
const SESSION = 'ses_aborted1';

const CAPABILITIES: RunnerIsolationCapabilities = {
  source: 'legacy-asserted',
  filesystemScope: 'scoped-worktree',
  networkEgressRestricted: true,
  cpuAndMemoryLimited: true,
  processTreeTermination: true,
  authoritativeCompletion: true,
  artifactPersistence: true,
};

const STATUS_NOTHING = { exitCode: 0, stdout: 'ocm-run: nothing is running in /tmp/fleet-test-worktree', stderr: '' };
const TOO_MANY_LINES = Array.from({ length: 1100 }, (_, index) => `noise ${index}`).join('\n');

interface Launcher {
  readonly runSubprocess: SubprocessRunner;
  readonly calls: string[][];
}

/** A scripted `bin/ocm-run`: one result for `--status` calls, one for the start. */
function launcher(start: SubprocessResult, status: SubprocessResult): Launcher {
  const calls: string[][] = [];
  const runSubprocess: SubprocessRunner = async (_command, args) => {
    calls.push([...args]);
    return args.includes('--status') ? status : start;
  };
  return { runSubprocess, calls };
}

function startRequest(): StartRunnerSessionRequest {
  return {
    attemptId: 'att-1',
    worktreePath: WORKTREE,
    briefPackagePath: BRIEF_PATH,
    baseCommit: COMMIT,
    stepLimit: 50,
    timeLimitSeconds: 3600,
    requiredCapabilities: CAPABILITIES,
    modelAssignment: { model: 'glm-5' },
  };
}

function adapterFor(runSubprocess: SubprocessRunner): ExecutionRunnerAdapter {
  return new ExecutionRunnerAdapter({ runSubprocess, remotePort: 4166 });
}

describe('ExecutionRunnerAdapter.startSession on an aborted start', () => {
  it('aborted+nothing-running -> seat-failed and the next seat is prepared', async () => {
    const abortedStart = launcher(
      { exitCode: 1, stdout: '', stderr: `session ${SESSION} did not appear; aborting it\naborted the session ${SESSION}` },
      STATUS_NOTHING,
    );
    const result = await adapterFor(abortedStart.runSubprocess).startSession(startRequest());
    expect(result.outcome).toBe('runner-unavailable');
    expect(abortedStart.calls).toHaveLength(2);
  });

  it('aborting-it intent without confirmation stays uncertain', async () => {
    const intent = launcher(
      { exitCode: 1, stdout: '', stderr: `session ${SESSION} did not appear within the start budget; aborting it` },
      STATUS_NOTHING,
    );
    const result = await adapterFor(intent.runSubprocess).startSession(startRequest());
    expect(result.outcome).toBe('unknown');
  });

  it('synthetic failed-curl fixture without abort confirmation stays uncertain', async () => {
    const curl = launcher(
      {
        exitCode: 1,
        stdout: '',
        stderr: `curl: (7) Failed to connect to 127.0.0.1 port 4167\nsession ${SESSION} did not appear; aborting it`,
      },
      STATUS_NOTHING,
    );
    const result = await adapterFor(curl.runSubprocess).startSession(startRequest());
    expect(result.outcome).toBe('unknown');
  });

  it('abort intent with no session id stays uncertain even when status is empty', async () => {
    const bare = launcher({ exitCode: 1, stdout: '', stderr: 'curl failed; aborting it' }, STATUS_NOTHING);
    const result = await adapterFor(bare.runSubprocess).startSession(startRequest());
    expect(result.outcome).toBe('unknown');
  });

  it.each([
    ['status exits 1', { exitCode: 1, stdout: '', stderr: 'status failed' }],
    ['status exits 2', { exitCode: 2, stdout: '', stderr: 'usage' }],
    [
      'status exit 3 exceeds the line bound',
      { exitCode: 3, stdout: `ocm-run: running in ${WORKTREE}:\n${TOO_MANY_LINES}`, stderr: '' },
    ],
  ])('status-unreadable stays uncertain when %s', async (_label, status) => {
    const unreadable = launcher(
      { exitCode: 1, stdout: '', stderr: `aborted the session ${SESSION}` },
      status,
    );
    const result = await adapterFor(unreadable.runSubprocess).startSession(startRequest());
    expect(result.outcome).toBe('unknown');
  });

  it('a session that appears late is not double-dispatched', async () => {
    const late = launcher(
      {
        exitCode: 1,
        stdout: '',
        stderr: `session ${SESSION} did not appear; aborting it\naborted the session ${SESSION}`,
      },
      { exitCode: 3, stdout: `ocm-run: running in ${WORKTREE}:\n${SESSION}`, stderr: '' },
    );
    const result = await adapterFor(late.runSubprocess).startSession(startRequest());
    expect(result.outcome).toBe('unknown');
    if (result.outcome === 'unknown') {
      expect(result.reason).toContain(SESSION);
    }
  });

  it('truncated output in status adopt branch never adopts', async () => {
    const overlong = launcher(
      { exitCode: 1, stdout: `session started: ${SESSION}\n${TOO_MANY_LINES}`, stderr: '' },
      { exitCode: 3, stdout: `ocm-run: running in ${WORKTREE}:\n${SESSION}`, stderr: '' },
    );
    const byLines = await adapterFor(overlong.runSubprocess).startSession(startRequest());
    expect(byLines.outcome).toBe('unknown');

    const longLine = launcher(
      { exitCode: 1, stdout: `session started: ${SESSION}\n${'x'.repeat(4097)}`, stderr: '' },
      { exitCode: 3, stdout: `ocm-run: running in ${WORKTREE}:\n${SESSION}`, stderr: '' },
    );
    const byWidth = await adapterFor(longLine.runSubprocess).startSession(startRequest());
    expect(byWidth.outcome).toBe('unknown');
    expect(byWidth.outcome).not.toBe('started');
  });

  it('truncated or un-aborted launcher output stays uncertain', async () => {
    const truncated = launcher(
      { exitCode: 1, stdout: '', stderr: `aborted the session ${SESSION}\n${TOO_MANY_LINES}` },
      STATUS_NOTHING,
    );
    expect((await adapterFor(truncated.runSubprocess).startSession(startRequest())).outcome).toBe('unknown');

    const stray = launcher(
      { exitCode: 1, stdout: '', stderr: `aborted the session ${SESSION}\nunrelated ses_stray seen here` },
      STATUS_NOTHING,
    );
    expect((await adapterFor(stray.runSubprocess).startSession(startRequest())).outcome).toBe('unknown');
  });

  it.each([129, 130, 143])('signal-killed start (exit %i) stays uncertain even when status is empty', async (exitCode) => {
    const killed = launcher(
      { exitCode, stdout: '', stderr: `aborted the session ${SESSION}` },
      STATUS_NOTHING,
    );
    const result = await adapterFor(killed.runSubprocess).startSession(startRequest());
    expect(result.outcome).toBe('unknown');
  });
});

// ---------------------------------------------------------------------------
// DispatchAttemptUseCase over the real adapter, in-memory stores.
// ---------------------------------------------------------------------------

const FAKE_PROSE = '# Frozen brief prose';
const FAKE_MANIFEST = JSON.stringify({
  modelAssignment: { model: 'glm-5', agent: 'lane-agent', variant: 'default' },
  independentReviewer: 'reviewer-model',
});
const FAKE_DIGEST = simpleDeterministicHexDigest(FAKE_PROSE + '\n' + FAKE_MANIFEST);

function storedWorkOrder(): WorkOrderRecord {
  return {
    id: 'wo-1',
    projectId: 'proj-1',
    taskId: 'task-1',
    laneId: 'lane-1',
    repository: 'git@example.org:acme/app.git',
    baseCommit: COMMIT,
    ownedPaths: ['src/**'],
    policyRevision: 'policy-7',
    prerequisiteWorkOrderIds: [],
    state: 'implementing',
    revision: 1,
    createdAtIso: NOW,
    updatedAtIso: NOW,
  };
}

function storedAttempt(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: 'attempt-1',
    workOrderId: 'wo-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/lanes/attempt-1',
    baseCommit: COMMIT,
    state: 'running',
    outcome: null,
    briefDigest: 'digest-1',
    briefPackagePath: '.lane/brief.md',
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
    createdAtIso: NOW,
    updatedAtIso: NOW,
    ...overrides,
  };
}

function reservation(): CapacityReservationRecord {
  return {
    id: 'res-1',
    attemptId: 'attempt-1',
    hostId: 'host-1',
    slotIndex: 0,
    held: true,
    seatTool: 'opencode',
    reservedAtIso: NOW,
    releasedAtIso: null,
  };
}

function dispatchSetup(runSubprocess: SubprocessRunner) {
  const orders = new Map<string, WorkOrderRecord>([['wo-1', storedWorkOrder()]]);
  const attempts = new Map<string, AttemptRecord>();
  const entries: ActionJournalEntryRecord[] = [];
  const reservations = new Map<string, CapacityReservationRecord>([['res-1', reservation()]]);
  const journal = {
    releaseCount: 0,
    async appendJournalEntry(entry: ActionJournalEntryRecord) {
      entries.push(entry);
    },
    async listJournalEntriesForAttempt(attemptId: string) {
      return entries.filter((entry) => entry.attemptId === attemptId);
    },
    async saveCapacityReservation(record: CapacityReservationRecord) {
      reservations.set(record.id, record);
    },
    async listActiveReservations() {
      return [...reservations.values()].filter((record) => record.held);
    },
    async releaseCapacityReservation(attemptId: string, releasedAtIso: string) {
      journal.releaseCount += 1;
      for (const [id, record] of reservations) {
        if (record.attemptId === attemptId && record.held) {
          reservations.set(id, { ...record, held: false, releasedAtIso });
          return true;
        }
      }
      return false;
    },
    async reserveCapacityAtomically() {
      return { outcome: 'no-free-slot' as const, heldCount: 0, maxSlots: 0 };
    },
  };
  const attemptRepo = {
    async saveAttempt(record: AttemptRecord) {
      attempts.set(record.id, record);
    },
    async findAttemptById(attemptId: string) {
      return attempts.get(attemptId) ?? null;
    },
    async listAttemptsByWorkOrder(workOrderId: string) {
      return [...attempts.values()].filter((attempt) => attempt.workOrderId === workOrderId);
    },
    async listAllAttempts() {
      return [...attempts.values()];
    },
  };
  const workOrderRepo = {
    async saveWorkOrder(record: WorkOrderRecord) {
      orders.set(record.id, record);
    },
    async findWorkOrderById(workOrderId: string) {
      return orders.get(workOrderId) ?? null;
    },
    async listWorkOrdersByProject() {
      return [...orders.values()];
    },
  };
  const workspace = {
    async inspectWorktree(request: { worktreePath: string; baseCommit: string }) {
      return {
        worktreePath: request.worktreePath,
        checkedOutCommit: request.baseCommit,
        matchesBaseCommit: true,
        uncommittedPaths: [],
        untrackedPaths: [],
        residueFromEarlierAttempts: [],
        missingExpectedArtifacts: [],
      };
    },
    async readWorktreeFile(_worktreePath: string, relativePath: string) {
      return relativePath === '.lane/brief-manifest.json' ? FAKE_MANIFEST : FAKE_PROSE;
    },
  };
  const useCase = new DispatchAttemptUseCase({
    workOrderRepo,
    attemptRepo,
    journal,
    workspace,
    runner: new ExecutionRunnerAdapter({ runSubprocess, remotePort: 4166 }),
  } as never);
  return { attempts, entries, journal, useCase };
}

function dispatchRequest(): DispatchAttemptRequest {
  return {
    attemptId: 'attempt-1',
    workOrderId: 'wo-1',
    worktreePath: '/lanes/attempt-1',
    briefPackagePath: '.lane/brief.md',
    briefDigest: FAKE_DIGEST,
    baseCommit: COMMIT,
    stepLimit: 40,
    timeLimitSeconds: 3600,
    expectedArtifacts: ['dist/report.json'],
    nowIso: NOW,
  } as DispatchAttemptRequest;
}

describe('DispatchAttemptUseCase on an aborted start', () => {
  it('aborted+nothing-running cancels with runner-unavailable and releases capacity', async () => {
    const launch = launcher(
      { exitCode: 1, stdout: '', stderr: `session ${SESSION} did not appear; aborting it\naborted the session ${SESSION}` },
      STATUS_NOTHING,
    );
    const setup = dispatchSetup(launch.runSubprocess);
    setup.attempts.set('attempt-1', storedAttempt({ state: 'intent-recorded' }));

    const result = await setup.useCase.dispatchAttempt(dispatchRequest());

    expect(result.outcome).toBe('runner-unavailable');
    expect(setup.attempts.get('attempt-1')).toMatchObject({ state: 'cancelled', stopReason: 'runner-unavailable' });
    expect(setup.journal.releaseCount).toBe(1);
  });

  it.each([
    ['aborting-it intent without confirmation', `session ${SESSION} did not appear; aborting it`],
    ['a failed-curl fixture without abort confirmation', `curl: (7) Failed to connect\nsession ${SESSION} did not appear; aborting it`],
  ])('%s journals uncertain and reconciles', async (_label, stderr) => {
    const launch = launcher({ exitCode: 1, stdout: '', stderr }, STATUS_NOTHING);
    const setup = dispatchSetup(launch.runSubprocess);
    setup.attempts.set('attempt-1', storedAttempt({ state: 'intent-recorded' }));

    const result = await setup.useCase.dispatchAttempt(dispatchRequest());

    expect(result.outcome).toBe('unknown');
    expect(setup.entries.find((entry) => entry.action === 'dispatch' && entry.status === 'uncertain')).toMatchObject({ status: 'uncertain' });
    expect(setup.attempts.get('attempt-1')?.state).toBe('reconciling');
  });

  it('status-unreadable journals uncertain and reconciles', async () => {
    const launch = launcher(
      { exitCode: 1, stdout: '', stderr: `aborted the session ${SESSION}` },
      { exitCode: 1, stdout: '', stderr: 'status failed' },
    );
    const setup = dispatchSetup(launch.runSubprocess);
    setup.attempts.set('attempt-1', storedAttempt({ state: 'intent-recorded' }));

    const result = await setup.useCase.dispatchAttempt(dispatchRequest());

    expect(result.outcome).toBe('unknown');
    expect(setup.entries.find((entry) => entry.action === 'dispatch' && entry.status === 'uncertain')).toMatchObject({ status: 'uncertain' });
    expect(setup.attempts.get('attempt-1')?.state).toBe('reconciling');
  });

  it('exit 1 + no session id + empty status stays uncertain', async () => {
    const authFailure = launcher({ exitCode: 1, stdout: '', stderr: 'auth failed: transport refused' }, STATUS_NOTHING);
    const startResult = await adapterFor(authFailure.runSubprocess).startSession(startRequest());
    expect(startResult.outcome).toBe('unknown');

    const launch = launcher({ exitCode: 1, stdout: '', stderr: 'auth failed: transport refused' }, STATUS_NOTHING);
    const setup = dispatchSetup(launch.runSubprocess);
    setup.attempts.set('attempt-1', storedAttempt({ state: 'intent-recorded' }));

    const result = await setup.useCase.dispatchAttempt(dispatchRequest());

    expect(result.outcome).toBe('unknown');
    expect(setup.entries.find((entry) => entry.action === 'dispatch' && entry.status === 'uncertain')).toMatchObject({ status: 'uncertain' });
    expect(setup.attempts.get('attempt-1')?.state).toBe('reconciling');
  });
});

// ---------------------------------------------------------------------------
// AdvanceLaneRunUseCase: a runner-unavailable refusal pivots to the next seat.
// ---------------------------------------------------------------------------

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

const PROSE = '# Task\n\nFail on the first-pass seat.\n';
const MANIFEST = JSON.stringify({ stepLimit: 100, timeLimitSeconds: 2700, expectedArtifacts: [] });

function advanceAttempt(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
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
    briefDigest: simpleDeterministicHexDigest(PROSE + '\n' + MANIFEST),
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
  } as AttemptRecord;
}

function runRecord(): LaneRunRecord {
  const result = LaneRun.create({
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
  });
  expect(result.success).toBe(true);
  if (!result.success) {
    throw new Error('fixture must be a valid LaneRun record');
  }
  return result.value.toRecord();
}

interface PivotHarness {
  readonly runRepo: LaneRunRepositoryAdapter;
  readonly runJournal: LaneRunJournalAdapter;
  readonly attemptRepo: AttemptRepositoryAdapter;
  readonly deps: AdvanceLaneRunDependencies;
  refuseWith(stopReason: string, reason: string): void;
}

async function pivotHarness(): Promise<PivotHarness> {
  const runRepo = new LaneRunRepositoryAdapter();
  const runJournal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const attemptRepo = new AttemptRepositoryAdapter();
  let refusal: { readonly stopReason: string; readonly reason: string } | null = null;
  let ulid = 0;
  const created = await runRepo.create(runRecord());
  expect(created.outcome).toBe('saved');
  const leased = await runRepo.acquireLease(RUN_ID, {
    holderId: HOLDER,
    observedFence: 0,
    leaseUntilIso: LEASE_UNTIL,
    nowIso: NOW,
  });
  expect(leased.outcome).toBe('saved');
  await attemptRepo.saveAttempt(advanceAttempt());
  const deps: AdvanceLaneRunDependencies = {
    runRepo,
    runJournal,
    attemptRepo,
    executionJournal: {
      listActiveReservations: async () => [
        {
          id: 'res-attempt-example-1',
          attemptId: 'attempt-example-1',
          hostId: 'lane-host-example',
          slotIndex: 0,
          held: true,
          seatTool: 'opencode' as const,
          reservedAtIso: NOW,
          releasedAtIso: null,
        },
      ],
      listJournalEntriesForAttempt: async () => [],
    },
    artifactPort: {
      readBriefFile: async () => PROSE,
      readBriefManifest: async () => MANIFEST,
      verifyArtifactManifest: async () => ({ outcome: 'missing' }),
    },
    reconcileAttempt: {
      reconcileAttempt: async () => {
        throw new Error('reconcile is not expected in this test');
      },
    },
    admission: {
      admit: async () => ({ outcome: 'admitted' }),
    },
    sameModelFamily: (left, right) => left === right,
    dispatchAttempt: {
      dispatchAttempt: async (request): Promise<DispatchAttemptResult> => {
        if (refusal === null) {
          throw new Error('the dispatch refusal must be configured');
        }
        const existing = await attemptRepo.findAttemptById(request.attemptId);
        if (existing !== null) {
          await attemptRepo.saveAttempt({
            ...existing,
            state: 'cancelled',
            outcome: 'stopped',
            stopReason: refusal.stopReason as AttemptRecord['stopReason'],
            revision: (existing.revision ?? 0) + 1,
            updatedAtIso: LATER,
          });
        }
        return { outcome: 'refused', reason: refusal.reason };
      },
    },
    newUlid: () => {
      const id = '01JB00000000000000000000' + String(ulid).padStart(2, '0');
      ulid += 1;
      return id;
    },
  };
  return {
    runRepo,
    runJournal,
    attemptRepo,
    deps,
    refuseWith: (stopReason, reason) => {
      refusal = { stopReason, reason };
    },
  };
}

function advance(harness: PivotHarness) {
  return new AdvanceLaneRunUseCase(harness.deps).advanceLaneRun({
    runId: RUN_ID,
    lease: { holderId: HOLDER, fence: 1 },
    halted: false,
    nowIso: LATER,
  });
}

async function conduct(harness: PivotHarness, state: LaneRunStateValue): Promise<void> {
  const entry = laneRunConductEntry(harness.deps.newUlid(), RUN_ID, state, NOW);
  const appended = await harness.runJournal.append(entry);
  expect(appended.outcome).toBe('appended');
}

async function advanceTokens(harness: PivotHarness): Promise<string[]> {
  const entries = await harness.runJournal.listForRun(RUN_ID);
  return entries
    .filter((entry) => entry.kind === 'result' && entry.detail?.startsWith('next-seat-'))
    .map((entry) => entry.detail as string);
}

describe('AdvanceLaneRunUseCase on an aborted start', () => {
  it('aborted+nothing-running journals runner-refused with the next seat and prepares it next', async () => {
    const harness = await pivotHarness();
    harness.refuseWith('runner-unavailable', 'aborted the session ' + SESSION);
    await conduct(harness, 'seat-failed');

    const refused = await advance(harness);
    expect(refused).toMatchObject({
      outcome: 'acted',
      step: 'dispatch',
      result: 'refused',
      reasonCode: 'runner-refused',
    });
    expect(await advanceTokens(harness)).toEqual(['next-seat-provider-error-1']);

    await advance(harness);
    const prepared = await advance(harness);
    expect(prepared).toMatchObject({ outcome: 'acted', step: 'prepare', result: 'completed', reasonCode: 'prepared' });
    const attemptIds = (await harness.runRepo.get(RUN_ID))?.attemptIds ?? [];
    const latest = await harness.attemptRepo.findAttemptById(attemptIds[attemptIds.length - 1] ?? '');
    expect(latest?.seatSelection?.seatIndex).toBe(1);
    expect(await advanceTokens(harness)).toEqual(['next-seat-provider-error-1']);
  });
});
