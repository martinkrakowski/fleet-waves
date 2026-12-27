import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { types } from 'node:util';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { CollectAttemptArtifactsUseCase } from '../CollectAttemptArtifactsUseCase.use-case.js';
import { ReconcileAttemptUseCase } from '../ReconcileAttemptUseCase.use-case.js';
import { StopAttemptUseCase } from '../StopAttemptUseCase.use-case.js';
import { recordAttemptUsageBestEffort } from '../record-attempt-usage.js';
import type {
  ActionJournalEntryRecord,
  AttemptRecord,
  AttemptUsageRecord,
  CommandCompletionReceipt,
} from '../../../domain/execution-records.js';
import type { LaneUsageLogRow } from '../../../domain/lane-usage-log.js';
import type { SpendLedgerRow } from '../../../domain/spend-ledger.js';
import type { AttemptArtifactPort } from '../../ports/out/AttemptArtifactPort.out-port.js';
import type { AttemptRepositoryPort } from '../../ports/out/AttemptRepositoryPort.out-port.js';
import type { ExecutionJournalPort } from '../../ports/out/ExecutionJournalPort.out-port.js';
import type { ExecutionRunnerPort } from '../../ports/out/ExecutionRunnerPort.out-port.js';
import type { LaneUsageLogAppendResult } from '../../ports/out/LaneUsageLogPort.out-port.js';
import type { SpendLedgerAppendResult } from '../../ports/out/SpendLedgerPort.out-port.js';
import type { UsagePort } from '../../ports/out/UsagePort.out-port.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { SpendLedgerFileAdapter } from '../../../infrastructure/adapters/SpendLedgerFileAdapter.adapter.js';

const NOW_ISO = '2026-12-27T10:00:00.000Z';
const ATTEMPT_ID = 'attempt-1';
const SESSION_ID = 'session-1';

function attempt(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: ATTEMPT_ID,
    workOrderId: 'wo-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/lanes/run-1/attempt-1',
    baseCommit: 'abc123',
    state: 'running',
    revision: 1,
    outcome: null,
    briefDigest: 'digest-1',
    briefPackagePath: '.lane/brief.md',
    sessionId: SESSION_ID,
    completionReceipt: null,
    artifacts: null,
    runner: {
      kind: 'opencode',
      remotePort: 4097,
      host: null,
      hostName: null,
      agent: null,
      model: null,
      variant: null,
    },
    createdAtIso: '2026-12-27T08:00:00.000Z',
    updatedAtIso: '2026-12-27T08:00:00.000Z',
    ...overrides,
  };
}

function meteredUsage(
  overrides: Partial<AttemptUsageRecord> = {},
): AttemptUsageRecord {
  return {
    source: 'opencode-db',
    readAtIso: NOW_ISO,
    sessionId: SESSION_ID,
    steps: 12,
    wallSeconds: 120,
    runnerMinutes: 2,
    tokensInput: 500,
    tokensOutput: 100,
    tokensReasoning: 25,
    tokensCacheRead: 50,
    tokensCacheWrite: 5,
    costUsd: 0.02,
    model: 'openai/gpt-6-luna',
    agent: 'implementer',
    reason: null,
    ...overrides,
  };
}

function completionReceipt(): CommandCompletionReceipt {
  return {
    attemptId: ATTEMPT_ID,
    sessionId: SESSION_ID,
    endedAtIso: NOW_ISO,
    authoritative: true,
    exitStatus: 0,
    stoppedByRequest: false,
  };
}

class UsageLogFake {
  readonly rows: LaneUsageLogRow[] = [];

  async append(row: LaneUsageLogRow): Promise<LaneUsageLogAppendResult> {
    if (this.rows.some((stored) => stored.attemptId === row.attemptId)) {
      return { outcome: 'duplicate' };
    }
    this.rows.push(row);
    return { outcome: 'appended' };
  }
}

class SpendLedgerFake {
  readonly rows: SpendLedgerRow[] = [];

  constructor(private readonly mode: 'append' | 'refuse' = 'append') {}

  async append(row: SpendLedgerRow): Promise<SpendLedgerAppendResult> {
    if (this.mode === 'refuse') {
      return { outcome: 'refused', reason: 'store-unreadable' };
    }
    // One file per month, as the real ledger: only the row's own month is searched.
    if (
      this.rows.some(
        (stored) =>
          stored.attemptId === row.attemptId && stored.month === row.month,
      )
    ) {
      return { outcome: 'duplicate' };
    }
    this.rows.push(row);
    return { outcome: 'appended' };
  }
}

function attemptRepo(
  seed: AttemptRecord,
): AttemptRepositoryPort & { attempts: Map<string, AttemptRecord> } {
  const attempts = new Map([[seed.id, seed]]);
  return {
    attempts,
    async saveAttempt(record) {
      attempts.set(record.id, record);
    },
    async findAttemptById(attemptId) {
      return attempts.get(attemptId) ?? null;
    },
    async listAttemptsByWorkOrder(workOrderId) {
      return [...attempts.values()].filter(
        (record) => record.workOrderId === workOrderId,
      );
    },
    async listAllAttempts() {
      return [...attempts.values()];
    },
  };
}

function actionJournal(): ExecutionJournalPort & {
  entries: ActionJournalEntryRecord[];
  releaseCount: number;
} {
  const entries: ActionJournalEntryRecord[] = [];
  const journal = {
    entries,
    releaseCount: 0,
    async listJournalEntriesForAttempt() {
      return entries;
    },
    async appendJournalEntry(entry: ActionJournalEntryRecord) {
      entries.push(entry);
    },
    async releaseCapacityReservation() {
      journal.releaseCount += 1;
      return true;
    },
  };
  return journal as unknown as ExecutionJournalPort & {
    entries: ActionJournalEntryRecord[];
    releaseCount: number;
  };
}

function endingRunner(): ExecutionRunnerPort {
  return {
    async inspectSession() {
      return {
        runnerReachable: 'reachable',
        workspacePreparation: 'prepared',
        workerCommand: 'ended',
        completionReceipt: completionReceipt(),
        artifactsCollected: false,
      };
    },
    async stopSession() {
      return { outcome: 'terminated', receipt: completionReceipt() };
    },
  } as unknown as ExecutionRunnerPort;
}

function measuringUsage(): UsagePort {
  return {
    async readUsage() {
      return { outcome: 'read', usage: meteredUsage() };
    },
  };
}

function throwingUsage(): UsagePort {
  return {
    async readUsage() {
      throw new Error('usage read failed');
    },
  };
}

function collectingArtifactPort(): AttemptArtifactPort {
  return {
    async collectCompletedAttemptArtifacts() {
      return {
        outcome: 'collected',
        artifacts: {
          headCommit: 'head-1',
          commitsSinceBase: ['commit-1'],
          collectedArtifactPaths: [],
          notes: 'present',
        },
      };
    },
  } as unknown as AttemptArtifactPort;
}

function collectionRequest() {
  return {
    attemptId: ATTEMPT_ID,
    workOrderId: 'wo-1',
    expectedArtifacts: [],
    completionReceipt: completionReceipt(),
  };
}

/** The attempt ids the real ledger holds for one month. */
async function bookedIn(
  ledger: SpendLedgerFileAdapter,
  month: string,
): Promise<string[]> {
  const read = await ledger.readMonth(month);
  if (read.outcome !== 'read') {
    throw new Error(`expected a readable month, got ${read.reason}`);
  }
  return read.rows.map((row) => row.attemptId);
}

describe('reconcile attempt usage', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('records usage when an attempt ends', async () => {
    const repo = attemptRepo(attempt());
    const journal = actionJournal();
    const spendLedger = new SpendLedgerFake();

    const result = await new ReconcileAttemptUseCase({
      attemptRepo: repo,
      journal,
      runner: endingRunner(),
      usage: measuringUsage(),
      spendLedger,
      isProxy: types.isProxy,
    }).reconcileAttempt({ attemptId: ATTEMPT_ID, nowIso: NOW_ISO });

    expect(result.outcome).toBe('ended');
    if (result.outcome !== 'ended') {
      throw new Error('expected an ended attempt');
    }
    expect(result.attempt.usage).toEqual(meteredUsage());
    expect(repo.attempts.get(ATTEMPT_ID)?.usage).toEqual(meteredUsage());
    expect(spendLedger.rows).toHaveLength(1);
    expect(spendLedger.rows[0]).toMatchObject({
      attemptId: ATTEMPT_ID,
      costUsd: 0.02,
      tokensInput: 500,
    });
    expect(journal.entries.at(-1)?.detail).toBe(
      'Authoritative completion receipt matched',
    );
  });

  it('a failed usage read keeps the ended outcome', async () => {
    const repo = attemptRepo(attempt());
    const journal = actionJournal();
    const spendLedger = new SpendLedgerFake();

    const result = await new ReconcileAttemptUseCase({
      attemptRepo: repo,
      journal,
      runner: endingRunner(),
      usage: throwingUsage(),
      spendLedger,
      isProxy: types.isProxy,
    }).reconcileAttempt({ attemptId: ATTEMPT_ID, nowIso: NOW_ISO });

    expect(result.outcome).toBe('ended');
    if (result.outcome !== 'ended') {
      throw new Error('expected an ended attempt');
    }
    expect(result.attempt.usage).toMatchObject({
      source: 'unavailable',
      costUsd: null,
      reason: 'usage read failed',
    });
    expect(spendLedger.rows).toHaveLength(0);
    expect(journal.entries.at(-1)?.detail).toBe(
      'Authoritative completion receipt matched; usage unavailable: usage read failed',
    );
  });

  it('a failed usage save keeps the ended outcome and names the gap', async () => {
    const base = attemptRepo(attempt());
    const repo = {
      ...base,
      async saveAttempt(record: AttemptRecord) {
        if (record.usage !== undefined && record.usage !== null) {
          throw new Error('save failed');
        }
        await base.saveAttempt(record);
      },
    };
    const journal = actionJournal();
    const spendLedger = new SpendLedgerFake();

    const result = await new ReconcileAttemptUseCase({
      attemptRepo: repo,
      journal,
      runner: endingRunner(),
      usage: measuringUsage(),
      spendLedger,
      isProxy: types.isProxy,
    }).reconcileAttempt({ attemptId: ATTEMPT_ID, nowIso: NOW_ISO });

    expect(result.outcome).toBe('ended');
    if (result.outcome !== 'ended') {
      throw new Error('expected an ended attempt');
    }
    expect(result.attempt.usage).toBeUndefined();
    expect(repo.attempts.get(ATTEMPT_ID)?.usage).toBeUndefined();
    expect(spendLedger.rows).toHaveLength(1);
    expect(journal.entries.at(-1)?.detail).toBe(
      'Authoritative completion receipt matched; usage not saved on the attempt record',
    );
  });

  it('names a spend ledger gap in the journal', async () => {
    const journal = actionJournal();

    const result = await new ReconcileAttemptUseCase({
      attemptRepo: attemptRepo(attempt()),
      journal,
      runner: endingRunner(),
      usage: measuringUsage(),
      spendLedger: new SpendLedgerFake('refuse'),
      isProxy: types.isProxy,
    }).reconcileAttempt({ attemptId: ATTEMPT_ID, nowIso: NOW_ISO });

    expect(result.outcome).toBe('ended');
    expect(journal.entries.at(-1)?.detail).toBe(
      'Authoritative completion receipt matched; spend ledger gap: append refused: store-unreadable',
    );
  });

  it('a later collection adds no second spend row', async () => {
    const repo = attemptRepo(attempt());
    const spendLedger = new SpendLedgerFake();
    const deps = {
      attemptRepo: repo,
      journal: actionJournal(),
      runner: endingRunner(),
      usage: measuringUsage(),
      usageLog: new UsageLogFake(),
      spendLedger,
      isProxy: types.isProxy,
    };

    await new ReconcileAttemptUseCase(deps).reconcileAttempt({
      attemptId: ATTEMPT_ID,
      nowIso: NOW_ISO,
    });
    expect(spendLedger.rows.map((row) => row.attemptId)).toEqual([ATTEMPT_ID]);

    const collected = await new CollectAttemptArtifactsUseCase({
      ...deps,
      artifactPort: collectingArtifactPort(),
    }).collectAttemptArtifacts(collectionRequest());

    expect(collected.outcome).toBe('collected');
    expect(spendLedger.rows).toHaveLength(1);
  });

  it.each([
    {
      name: 'ended before and collected after the month boundary',
      createdAtIso: '2026-12-31T22:00:00.000Z',
      reconciledAtIso: '2026-12-31T23:59:59.999Z',
      collectedAtIso: '2027-01-01T00:00:00.000Z',
    },
    {
      name: 'created before and ended after the month boundary',
      createdAtIso: '2026-12-31T23:59:59.999Z',
      reconciledAtIso: '2027-01-01T00:00:00.000Z',
      collectedAtIso: '2027-01-01T00:10:00.000Z',
    },
    {
      name: 'created at an instant written without milliseconds',
      createdAtIso: '2026-12-31T22:00:00Z',
      reconciledAtIso: '2026-12-31T23:59:59.999Z',
      collectedAtIso: '2027-01-01T00:00:00.000Z',
    },
  ])(
    'books an attempt once, in the month it was created: $name',
    async ({ createdAtIso, reconciledAtIso, collectedAtIso }) => {
      vi.useFakeTimers({ toFake: ['Date'], now: new Date(collectedAtIso) });
      const spendLedger = new SpendLedgerFileAdapter();
      const deps = {
        attemptRepo: attemptRepo(attempt({ createdAtIso })),
        journal: actionJournal(),
        runner: endingRunner(),
        usage: measuringUsage(),
        spendLedger,
        isProxy: types.isProxy,
      };

      await new ReconcileAttemptUseCase(deps).reconcileAttempt({
        attemptId: ATTEMPT_ID,
        nowIso: reconciledAtIso,
      });
      expect(await bookedIn(spendLedger, '2026-12')).toEqual([ATTEMPT_ID]);
      expect(await bookedIn(spendLedger, '2027-01')).toEqual([]);

      const collected = await new CollectAttemptArtifactsUseCase({
        ...deps,
        artifactPort: collectingArtifactPort(),
      }).collectAttemptArtifacts(collectionRequest());

      expect(collected.outcome).toBe('collected');
      expect(await bookedIn(spendLedger, '2026-12')).toEqual([ATTEMPT_ID]);
      expect(await bookedIn(spendLedger, '2027-01')).toEqual([]);
    },
  );

  it('a collection that books first uses the month the attempt was created', async () => {
    vi.useFakeTimers({
      toFake: ['Date'],
      now: new Date('2027-01-01T00:00:00.000Z'),
    });
    const spendLedger = new SpendLedgerFileAdapter();

    const collected = await new CollectAttemptArtifactsUseCase({
      attemptRepo: attemptRepo(
        attempt({
          state: 'ended',
          createdAtIso: '2026-12-31T22:00:00.000Z',
          completionReceipt: completionReceipt(),
        }),
      ),
      journal: actionJournal(),
      artifactPort: collectingArtifactPort(),
      usage: measuringUsage(),
      spendLedger,
      isProxy: types.isProxy,
    }).collectAttemptArtifacts(collectionRequest());

    expect(collected.outcome).toBe('collected');
    expect(await bookedIn(spendLedger, '2026-12')).toEqual([ATTEMPT_ID]);
    expect(await bookedIn(spendLedger, '2027-01')).toEqual([]);
  });

  it('a later collection still writes the usage row with its outcome', async () => {
    const usageLog = new UsageLogFake();
    const deps = {
      attemptRepo: attemptRepo(attempt()),
      journal: actionJournal(),
      runner: endingRunner(),
      usage: measuringUsage(),
      usageLog,
      spendLedger: new SpendLedgerFake(),
      isProxy: types.isProxy,
    };

    await new ReconcileAttemptUseCase(deps).reconcileAttempt({
      attemptId: ATTEMPT_ID,
      nowIso: NOW_ISO,
    });
    expect(usageLog.rows).toHaveLength(0);

    const collected = await new CollectAttemptArtifactsUseCase({
      ...deps,
      artifactPort: collectingArtifactPort(),
    }).collectAttemptArtifacts(collectionRequest());

    expect(collected.outcome).toBe('collected');
    expect(usageLog.rows).toHaveLength(1);
    expect(usageLog.rows[0]).toMatchObject({
      attemptId: ATTEMPT_ID,
      outcome: 'done',
    });
  });

  it('a stop that books first and a later collection leave one row in the month of creation', async () => {
    vi.useFakeTimers({
      toFake: ['Date'],
      now: new Date('2027-01-01T00:00:00.000Z'),
    });
    const spendLedger = new SpendLedgerFileAdapter();
    const deps = {
      attemptRepo: attemptRepo(
        attempt({ createdAtIso: '2026-12-31T22:00:00.000Z' }),
      ),
      journal: actionJournal(),
      runner: endingRunner(),
      usage: measuringUsage(),
      spendLedger,
      isProxy: types.isProxy,
    };

    const stopped = await new StopAttemptUseCase(deps).stopAttempt({
      attemptId: ATTEMPT_ID,
      nowIso: '2026-12-31T23:59:59.999Z',
    });
    expect(stopped.outcome).toBe('terminated');
    expect(await bookedIn(spendLedger, '2026-12')).toEqual([ATTEMPT_ID]);

    const collected = await new CollectAttemptArtifactsUseCase({
      ...deps,
      artifactPort: collectingArtifactPort(),
    }).collectStoppedAttemptArtifacts({
      ...collectionRequest(),
      expectedHeadCommit: 'head-1',
    });

    expect(collected.outcome).toBe('collected');
    expect(await bookedIn(spendLedger, '2026-12')).toEqual([ATTEMPT_ID]);
    expect(await bookedIn(spendLedger, '2027-01')).toEqual([]);
  });

  it('a refused collection and a later one leave one row in the month of creation', async () => {
    vi.useFakeTimers({
      toFake: ['Date'],
      now: new Date('2026-12-31T23:59:59.999Z'),
    });
    const spendLedger = new SpendLedgerFileAdapter();
    const deps = {
      attemptRepo: attemptRepo(
        attempt({
          state: 'ended',
          createdAtIso: '2026-12-31T22:00:00.000Z',
          completionReceipt: completionReceipt(),
        }),
      ),
      journal: actionJournal(),
      usage: measuringUsage(),
      spendLedger,
      isProxy: types.isProxy,
    };

    const refused = await new CollectAttemptArtifactsUseCase({
      ...deps,
      artifactPort: {
        async collectCompletedAttemptArtifacts() {
          return { outcome: 'refused', reason: 'worktree is busy' };
        },
      } as unknown as AttemptArtifactPort,
    }).collectAttemptArtifacts(collectionRequest());
    expect(refused.outcome).toBe('refused');
    expect(await bookedIn(spendLedger, '2026-12')).toEqual([ATTEMPT_ID]);

    vi.setSystemTime(new Date('2027-01-01T00:00:00.000Z'));
    const collected = await new CollectAttemptArtifactsUseCase({
      ...deps,
      artifactPort: collectingArtifactPort(),
    }).collectAttemptArtifacts(collectionRequest());

    expect(collected.outcome).toBe('collected');
    expect(await bookedIn(spendLedger, '2026-12')).toEqual([ATTEMPT_ID]);
    expect(await bookedIn(spendLedger, '2027-01')).toEqual([]);
  });

  it('two concurrent writers on both sides of a month boundary store one row', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'spend-booking-'));
    try {
      const seed = attempt({
        state: 'ended',
        createdAtIso: '2026-12-31T22:00:00.000Z',
        usage: meteredUsage(),
      });
      const results = await Promise.all(
        ['2026-12-31T23:59:59.999Z', '2027-01-01T00:00:00.000Z'].map(
          (nowIso) =>
            recordAttemptUsageBestEffort({
              attempt: seed,
              nowIso,
              attemptRepo: attemptRepo(seed),
              deps: {
                spendLedger: new SpendLedgerFileAdapter({
                  stateDir,
                  lockTimeoutMs: 10_000,
                }),
                isProxy: types.isProxy,
              },
            }),
        ),
      );

      expect(results.map((result) => result.gap)).toEqual([
        undefined,
        undefined,
      ]);
      const ledger = new SpendLedgerFileAdapter({ stateDir });
      expect(await bookedIn(ledger, '2026-12')).toEqual([ATTEMPT_ID]);
      expect(await bookedIn(ledger, '2027-01')).toEqual([]);
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  it.each(['', 'yesterday', '2026-12', '2026-02-31T10:00:00.000Z', '2026-12-27T08:00:00.000'])(
    'books no row and names the gap when the stored creation time is %j',
    async (createdAtIso) => {
      const journal = actionJournal();
      const spendLedger = new SpendLedgerFake();

      const result = await new ReconcileAttemptUseCase({
        attemptRepo: attemptRepo(attempt({ createdAtIso })),
        journal,
        runner: endingRunner(),
        usage: measuringUsage(),
        spendLedger,
        isProxy: types.isProxy,
      }).reconcileAttempt({ attemptId: ATTEMPT_ID, nowIso: NOW_ISO });

      expect(result.outcome).toBe('ended');
      expect(spendLedger.rows).toHaveLength(0);
      expect(journal.entries.at(-1)?.detail).toBe(
        'Authoritative completion receipt matched; spend ledger gap: attempt creation time is invalid',
      );
    },
  );

  it('keeps the attempt retryable when the reservation release fails', async () => {
    const repo = attemptRepo(attempt());
    const journal = new ExecutionJournalAdapter();
    await journal.saveCapacityReservation({
      id: 'reservation-1',
      attemptId: ATTEMPT_ID,
      hostId: 'host-1',
      slotIndex: 0,
      held: true,
      seatTool: 'opencode',
      reservedAtIso: '2026-12-27T08:00:00.000Z',
      releasedAtIso: null,
    });
    const release = journal.releaseCapacityReservation.bind(journal);
    const released: boolean[] = [];
    vi.spyOn(journal, 'releaseCapacityReservation')
      .mockRejectedValueOnce(new Error('release failed'))
      .mockImplementation(async (attemptId, releasedAtIso) => {
        const isReleased = await release(attemptId, releasedAtIso);
        released.push(isReleased);
        return isReleased;
      });
    const spendLedger = new SpendLedgerFake();
    const useCase = new ReconcileAttemptUseCase({
      attemptRepo: repo,
      journal,
      runner: endingRunner(),
      usage: measuringUsage(),
      spendLedger,
      isProxy: types.isProxy,
    });

    const reason =
      'Session ended, but its capacity reservation could not be released';
    expect(
      await useCase.reconcileAttempt({ attemptId: ATTEMPT_ID, nowIso: NOW_ISO }),
    ).toEqual({ outcome: 'unknown', attempt: attempt(), reason });
    expect(repo.attempts.get(ATTEMPT_ID)?.state).toBe('running');
    expect(repo.attempts.get(ATTEMPT_ID)?.usage).toBeUndefined();
    expect(spendLedger.rows).toHaveLength(0);
    expect(
      await journal.listJournalEntriesForAttempt(ATTEMPT_ID),
    ).toMatchObject([
      { action: 'reconcile', status: 'ambiguous', detail: reason },
    ]);
    expect(await journal.listActiveReservations()).toHaveLength(1);

    const result = await useCase.reconcileAttempt({
      attemptId: ATTEMPT_ID,
      nowIso: NOW_ISO,
    });
    expect(result.outcome).toBe('ended');
    if (result.outcome !== 'ended') {
      throw new Error('expected an ended attempt');
    }
    expect(result.attempt.usage).toEqual(meteredUsage());
    expect(repo.attempts.get(ATTEMPT_ID)?.usage).toEqual(meteredUsage());
    expect(spendLedger.rows).toHaveLength(1);
    expect(released).toEqual([true]);
    expect(await journal.listActiveReservations()).toHaveLength(0);
    const entries = await journal.listJournalEntriesForAttempt(ATTEMPT_ID);
    expect(entries).toHaveLength(2);
    expect(entries.at(-1)?.detail).toBe(
      'Authoritative completion receipt matched',
    );
  });

  it('a failed release whose journal entry fails too is still answered as unknown', async () => {
    const repo = attemptRepo(attempt());
    const journal = actionJournal();
    journal.releaseCapacityReservation = async () => {
      throw new Error('release failed');
    };
    journal.appendJournalEntry = async () => {
      throw new Error('journal failed');
    };

    const result = await new ReconcileAttemptUseCase({
      attemptRepo: repo,
      journal,
      runner: endingRunner(),
    }).reconcileAttempt({ attemptId: ATTEMPT_ID, nowIso: NOW_ISO });

    expect(result.outcome).toBe('unknown');
    expect(repo.attempts.get(ATTEMPT_ID)?.state).toBe('running');
  });

  it('reconcile without usage ports behaves as before', async () => {
    const repo = attemptRepo(attempt());
    const journal = actionJournal();

    const result = await new ReconcileAttemptUseCase({
      attemptRepo: repo,
      journal,
      runner: endingRunner(),
    }).reconcileAttempt({ attemptId: ATTEMPT_ID, nowIso: NOW_ISO });

    expect(result.outcome).toBe('ended');
    if (result.outcome !== 'ended') {
      throw new Error('expected an ended attempt');
    }
    expect(result.attempt.usage).toBeUndefined();
    expect(journal.releaseCount).toBe(1);
    expect(journal.entries.at(-1)?.detail).toBe(
      'Authoritative completion receipt matched',
    );
  });
});
