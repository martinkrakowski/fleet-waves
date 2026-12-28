import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  PullStartLedgerFileAdapter,
  pullStartJobId,
  type ActionJournalEntryRecord,
  type AttemptRecord,
  type CapacityReservationRecord,
  type PullStartClientPort,
  type PullStartJob,
  type PullStartRead,
} from '@fleet/work-execution';

import { createFleetCliRuntime } from '../composition.js';
import { buildLiveConductorDriver } from '../conductor-wiring.js';

const NOW = Date.parse('2026-12-28T12:00:00.000Z');
const NOW_ISO = new Date(NOW).toISOString();
const SETTLED_AT = new Date(NOW - 181_000).toISOString();
const ATTEMPT_ID = 'attempt-late-1';

const ATTEMPT = {
  id: ATTEMPT_ID,
  workOrderId: 'wo-late-1',
  kind: 'initial',
  fixNumber: 0,
  priorAttemptId: null,
  worktreePath: `/work/lanes/${ATTEMPT_ID}`,
  baseCommit: 'a'.repeat(40),
  state: 'reconciling',
  dispatchRevision: 1,
  outcome: null,
  briefDigest: 'digest-late',
  briefPackagePath: '.lane/brief.md',
  sessionId: null,
  completionReceipt: null,
  artifacts: null,
  revision: 3,
  runner: {
    kind: 'opencode',
    remotePort: 4166,
    host: null,
    hostName: null,
    agent: 'attempt/agent',
    model: 'attempt/model',
    variant: 'attempt/variant',
  },
  createdAtIso: NOW_ISO,
  updatedAtIso: NOW_ISO,
} as const satisfies AttemptRecord;

const UNCERTAIN_DISPATCH: ActionJournalEntryRecord = {
  id: 'entry-uncertain-dispatch',
  attemptId: ATTEMPT_ID,
  workOrderId: ATTEMPT.workOrderId,
  action: 'dispatch',
  baseCommit: ATTEMPT.baseCommit,
  recordedAtIso: NOW_ISO,
  status: 'uncertain',
  sessionId: null,
  detail: 'the runner call did not answer',
};

const RESERVATION: CapacityReservationRecord = {
  id: 'res-late-1',
  attemptId: ATTEMPT_ID,
  hostId: 'host-1',
  slotIndex: 0,
  held: true,
  seatTool: 'opencode',
  reservedAtIso: NOW_ISO,
  releasedAtIso: null,
};

/** The intent the composed ledger must hold for the reader to ask the client. */
function intentOf(attempt: AttemptRecord): PullStartJob {
  const jobId = pullStartJobId(attempt.id, attempt.dispatchRevision ?? 0);
  return {
    jobId,
    leaseId: `${jobId}.l1`,
    epoch: 1,
    attemptId: attempt.id,
    repository: 'org/repo',
    worktree: attempt.worktreePath,
    briefRef: '.lane/brief.md',
    baseCommit: attempt.baseCommit,
    timeoutSeconds: 600,
    seat: { model: 'stored/model', agent: 'stored/agent', variant: 'stored/variant' },
  };
}

/** The reader the advance step of the live conductor holds. */
function readerOfLiveAdvance(runtime: ReturnType<typeof createFleetCliRuntime>): unknown {
  const pass = buildLiveConductorDriver(runtime, { maxActiveRuns: 1 }).pass as unknown as {
    readonly deps: { readonly advance: { readonly deps: { readonly readLateStart?: unknown; readonly runRepo?: unknown } } };
  };
  // Guards the path of this look inside: a renamed field must not read as "no reader".
  expect(pass.deps.advance.deps.runRepo).toBeDefined();
  return pass.deps.advance.deps.readLateStart;
}

describe('late pull-start reader wiring', () => {
  let dir = '';
  let caseNumber = 0;
  let readStart: ReturnType<typeof vi.fn<PullStartClientPort['readStart']>>;
  let createClient: ReturnType<typeof vi.fn<() => PullStartClientPort | null>>;

  beforeEach(() => {
    // Pin Date.now for the composed reader and every recorded instant; leave timers real for file locks.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(NOW));
    dir = mkdtempSync(join(tmpdir(), 'fleet-v2-late-start-wiring-'));
    readStart = vi.fn<PullStartClientPort['readStart']>();
    createClient = vi.fn(() => ({
      admitStart: async () => ({ admitted: true as const }),
      submitStart: async () => ({ outcome: 'submitted' as const }),
      readStart,
      cancelStart: async () => undefined,
    }));
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  async function compose(switchValue: string | undefined, useStateDir = true) {
    const stateDir = useStateDir ? join(dir, `case-${++caseNumber}`) : undefined;
    if (stateDir !== undefined) mkdirSync(stateDir, { recursive: true });
    const runtime = createFleetCliRuntime({
      stateDir,
      env: switchValue === undefined ? {} : { FLEET_RUNNER_DURABLE_OUTCOMES: switchValue },
      createPullStartClient: createClient,
      runnerRemotePort: 4166,
      runSubprocess: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    });
    await runtime.execution.attemptRepository.saveAttempt(ATTEMPT);
    await runtime.execution.executionJournal.appendJournalEntry(UNCERTAIN_DISPATCH);
    await runtime.execution.executionJournal.saveCapacityReservation(RESERVATION);
    if (stateDir !== undefined) {
      const ledger = new PullStartLedgerFileAdapter({ stateDir });
      await expect(ledger.recordIntent(intentOf(ATTEMPT), SETTLED_AT)).resolves.toBe('recorded');
    }
    return runtime;
  }

  it('passes no reader while the switch is off', async () => {
    const refused: PullStartRead = {
      state: 'ended',
      outcome: 'refused',
      reason: 'model provider/model-1 not found',
      sessionId: null,
    };
    readStart.mockResolvedValue(refused);

    for (const value of [undefined, '', '0', 'true', ' 1']) {
      const runtime = await compose(value);
      expect(runtime.execution.readLateStart, String(value)).toBeUndefined();
      await expect(
        runtime.execution.reconcileAttempt.reconcileAttempt({ attemptId: ATTEMPT_ID, nowIso: NOW_ISO }),
      ).resolves.toMatchObject({ outcome: 'unknown' });
      expect(readStart, String(value)).not.toHaveBeenCalled();
    }
    const off = await compose(undefined);
    expect(readerOfLiveAdvance(off)).toBeUndefined();
    const withoutStateDir = await compose('1', false);
    expect(withoutStateDir.execution.readLateStart).toBeUndefined();
    expect(readStart).not.toHaveBeenCalled();
  });

  it('gives the advance step of the live conductor the same reader when the switch is on', async () => {
    const runtime = await compose('1');
    expect(runtime.execution.readLateStart).toBeTypeOf('function');
    expect(readerOfLiveAdvance(runtime)).toBe(runtime.execution.readLateStart);
  });

  it('settles an uncertain start through the composed reconcile when the switch is on', async () => {
    readStart.mockResolvedValue({
      state: 'ended',
      outcome: 'refused',
      reason: 'model provider/model-1 not found',
      sessionId: null,
    });
    const runtime = await compose('1');
    expect(runtime.execution.readLateStart).toBeTypeOf('function');

    const result = await runtime.execution.reconcileAttempt.reconcileAttempt({
      attemptId: ATTEMPT_ID,
      nowIso: NOW_ISO,
    });
    expect(createClient.mock.calls).toEqual([[{ FLEET_RUNNER_DURABLE_OUTCOMES: '1' }]]);
    expect(readStart.mock.calls).toEqual([[pullStartJobId(ATTEMPT_ID, 1)]]);
    expect(result.outcome).toBe('cancelled');
    const stored = await runtime.execution.attemptRepository.findAttemptById(ATTEMPT_ID);
    expect(stored).toMatchObject({ state: 'cancelled', outcome: 'stopped', stopReason: 'model-missing' });
  });
});
