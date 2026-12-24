import { describe, expect, it } from 'vitest';
import { types } from 'node:util';

import { CollectAttemptArtifactsUseCase } from '../CollectAttemptArtifactsUseCase.use-case.js';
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
import type { CollectAttemptArtifactsRequest } from '../../ports/in/CollectAttemptArtifactsPort.in-port.js';
import type { AttemptArtifactPort } from '../../ports/out/AttemptArtifactPort.out-port.js';
import {
  AttemptRevisionConflictError,
  type AttemptRepositoryPort,
} from '../../ports/out/AttemptRepositoryPort.out-port.js';
import type { ExecutionJournalPort } from '../../ports/out/ExecutionJournalPort.out-port.js';
import type { ExecutionRunnerPort } from '../../ports/out/ExecutionRunnerPort.out-port.js';
import type {
  ReadUsageResult,
  UsagePort,
} from '../../ports/out/UsagePort.out-port.js';

const NOW_ISO = '2026-12-20T10:00:00.000Z';

function attempt(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: 'attempt-1',
    workOrderId: 'wo-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/lanes/run-1/attempt-1',
    baseCommit: 'abc123',
    state: 'ended',
    outcome: null,
    briefDigest: 'digest-1',
    briefPackagePath: '.lane/brief.md',
    sessionId: 'session-1',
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
    createdAtIso: '2026-12-20T08:00:00.000Z',
    updatedAtIso: '2026-12-20T08:00:00.000Z',
    ...overrides,
  };
}

function meteredUsage(
  overrides: Partial<AttemptUsageRecord> = {},
): AttemptUsageRecord {
  return {
    source: 'opencode-db',
    readAtIso: NOW_ISO,
    sessionId: 'session-1',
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

class UsageLogFake {
  readonly rows: LaneUsageLogRow[] = [];
  constructor(
    private readonly mode: 'append' | 'refuse' | 'throw' = 'append',
  ) {}

  async append(row: LaneUsageLogRow) {
    if (this.mode === 'throw') {
      throw new Error('usage log failed');
    }
    if (this.mode === 'refuse') {
      return {
        outcome: 'refused' as const,
        reason: 'store-unreadable' as const,
      };
    }
    this.rows.push(row);
    return { outcome: 'appended' as const };
  }
}

class SpendLedgerFake {
  readonly rows: SpendLedgerRow[] = [];
  constructor(
    private readonly mode:
      | 'append'
      | 'duplicate'
      | 'refuse'
      | 'throw' = 'append',
  ) {}

  async append(row: SpendLedgerRow) {
    if (this.mode === 'throw') {
      throw new Error('spend ledger failed');
    }
    if (this.mode === 'duplicate') {
      return { outcome: 'duplicate' as const };
    }
    if (this.mode === 'refuse') {
      return {
        outcome: 'refused' as const,
        reason: 'store-unreadable' as const,
      };
    }
    if (this.rows.some((stored) => stored.attemptId === row.attemptId)) {
      return { outcome: 'duplicate' as const };
    }
    this.rows.push(row);
    return { outcome: 'appended' as const };
  }
}

const SPEND_LEDGER_GAPS = {
  refuse: 'append refused: store-unreadable',
  throw: 'append failed',
} as const;

function usagePort(result: () => Promise<ReadUsageResult>) {
  const calls: AttemptRecord[] = [];
  const port: UsagePort = {
    async readUsage(request) {
      calls.push(request.attempt);
      return result();
    },
  };
  return { calls, port };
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
        (value) => value.workOrderId === workOrderId,
      );
    },
    async listAllAttempts() {
      return [...attempts.values()];
    },
  };
}

/** A repository that refuses a write not built on the stored revision. */
function revisionCheckingRepo(seed: AttemptRecord) {
  const repo = attemptRepo(seed);
  return {
    ...repo,
    async saveAttempt(record: AttemptRecord) {
      const expected = (repo.attempts.get(record.id)?.revision ?? 0) + 1;
      if (record.revision !== expected) {
        throw new AttemptRevisionConflictError(
          record.id,
          expected - 1,
          record.revision ?? 0,
        );
      }
      repo.attempts.set(record.id, record);
    },
  };
}

function measuringUsage(): UsagePort {
  return usagePort(async () => ({ outcome: 'read', usage: meteredUsage() }))
    .port;
}

function throwingUsage(): UsagePort {
  return usagePort(async () => {
    throw new Error('usage read failed');
  }).port;
}

function journal(): ExecutionJournalPort & {
  entries: ActionJournalEntryRecord[];
} {
  const entries: ActionJournalEntryRecord[] = [];
  return {
    entries,
    async listJournalEntriesForAttempt() {
      return entries;
    },
    async appendJournalEntry(entry: ActionJournalEntryRecord) {
      entries.push(entry);
    },
    async releaseCapacityReservation() {
      return false;
    },
  } as unknown as ExecutionJournalPort & {
    entries: ActionJournalEntryRecord[];
  };
}

function throwingJournal(
  throwOn: 'read' | 'append',
): ExecutionJournalPort & { entries: ActionJournalEntryRecord[] } {
  const entries: ActionJournalEntryRecord[] = [];
  return {
    entries,
    async listJournalEntriesForAttempt() {
      if (throwOn === 'read') {
        throw new Error('journal read failed');
      }
      return entries;
    },
    async appendJournalEntry(entry: ActionJournalEntryRecord) {
      if (throwOn === 'append') {
        throw new Error('journal append failed');
      }
      entries.push(entry);
    },
    async releaseCapacityReservation() {
      return false;
    },
  } as unknown as ExecutionJournalPort & {
    entries: ActionJournalEntryRecord[];
  };
}

function refusingArtifactPort(): AttemptArtifactPort {
  return {
    async collectCompletedAttemptArtifacts() {
      return {
        outcome: 'refused' as const,
        reason: 'worktree detached unexpectedly',
      };
    },
  } as unknown as AttemptArtifactPort;
}

function sealRefusingArtifactPort(): AttemptArtifactPort {
  return {
    async collectCompletedAttemptArtifacts() {
      return {
        outcome: 'collected' as const,
        artifacts: {
          headCommit: 'head1',
          commitsSinceBase: ['commit-1'],
          collectedArtifactPaths: [],
          notes: 'missing' as const,
        },
      };
    },
    async sealArtifactManifest() {
      return { outcome: 'refused' as const, reason: 'manifest seal failed' };
    },
  } as unknown as AttemptArtifactPort;
}

function receipt(): CommandCompletionReceipt {
  return {
    attemptId: 'attempt-1',
    sessionId: 'session-1',
    endedAtIso: NOW_ISO,
    authoritative: true,
    exitStatus: 0,
    stoppedByRequest: true,
  };
}

function terminatingRunner(): ExecutionRunnerPort {
  return {
    async stopSession() {
      return { outcome: 'terminated' as const, receipt: receipt() };
    },
  } as unknown as ExecutionRunnerPort;
}

function collectRequest(): CollectAttemptArtifactsRequest {
  return {
    attemptId: 'attempt-1',
    workOrderId: 'wo-1',
    expectedArtifacts: [],
    completionReceipt: receipt(),
  };
}

describe('recordAttemptUsageBestEffort', () => {
  it('attaches read usage and records both usage and spend rows', async () => {
    const usageLog = new UsageLogFake();
    const spendLedger = new SpendLedgerFake();
    const usage = usagePort(async () => ({
      outcome: 'read',
      usage: meteredUsage(),
    }));

    const result = await recordAttemptUsageBestEffort({
      attempt: attempt(),
      nowIso: NOW_ISO,
      attemptRepo: attemptRepo(attempt()),
      deps: {
        usage: usage.port,
        usageLog,
        spendLedger,
        isProxy: types.isProxy,
      },
    });

    expect(result.attempt.usage).toEqual(meteredUsage());
    expect(result.gap).toBeUndefined();
    expect(usage.calls).toHaveLength(1);
    expect(usageLog.rows).toHaveLength(1);
    expect(usageLog.rows[0]).toMatchObject({
      attemptId: 'attempt-1',
      source: 'opencode-db',
      model: 'openai/gpt-6-luna',
      tokensInput: 500,
      costUsd: 0.02,
    });
    expect(spendLedger.rows).toHaveLength(1);
    expect(spendLedger.rows[0]).toMatchObject({
      attemptId: 'attempt-1',
      model: 'openai/gpt-6-luna',
      tokensInput: 500,
      costUsd: 0.02,
    });
  });

  it('treats a duplicate spend row as already recorded', async () => {
    const spendLedger = new SpendLedgerFake('duplicate');

    const result = await recordAttemptUsageBestEffort({
      attempt: attempt(),
      nowIso: NOW_ISO,
      attemptRepo: attemptRepo(attempt()),
      deps: {
        usage: usagePort(async () => ({
          outcome: 'read',
          usage: meteredUsage(),
        })).port,
        spendLedger,
        isProxy: types.isProxy,
      },
    });

    expect(result.gap).toBeUndefined();
    expect(spendLedger.rows).toHaveLength(0);
  });

  it('reports a refused spend append and a thrown spend append without throwing', async () => {
    const refused = new SpendLedgerFake('refuse');
    const refusedResult = await recordAttemptUsageBestEffort({
      attempt: attempt(),
      nowIso: NOW_ISO,
      attemptRepo: attemptRepo(attempt()),
      deps: {
        usage: usagePort(async () => ({
          outcome: 'read',
          usage: meteredUsage(),
        })).port,
        spendLedger: refused,
        isProxy: types.isProxy,
      },
    });
    expect(refusedResult.gap).toBe(
      'spend ledger gap: append refused: store-unreadable',
    );

    const thrown = new SpendLedgerFake('throw');
    const thrownResult = await recordAttemptUsageBestEffort({
      attempt: attempt(),
      nowIso: NOW_ISO,
      attemptRepo: attemptRepo(attempt()),
      deps: {
        usage: usagePort(async () => ({
          outcome: 'read',
          usage: meteredUsage(),
        })).port,
        spendLedger: thrown,
        isProxy: types.isProxy,
      },
    });
    expect(thrownResult.gap).toBe('spend ledger gap: append failed');
  });

  it('skips the spend row when the Proxy detector is missing', async () => {
    const usageLog = new UsageLogFake();
    const spendLedger = new SpendLedgerFake();

    const result = await recordAttemptUsageBestEffort({
      attempt: attempt(),
      nowIso: NOW_ISO,
      attemptRepo: attemptRepo(attempt()),
      deps: {
        usage: usagePort(async () => ({
          outcome: 'read',
          usage: meteredUsage(),
        })).port,
        usageLog,
        spendLedger,
      },
    });

    expect(result.gap).toBeUndefined();
    expect(usageLog.rows).toHaveLength(1);
    expect(spendLedger.rows).toHaveLength(0);
  });

  it('falls back to unavailable usage when the read throws', async () => {
    const usageLog = new UsageLogFake();
    const cancelled = attempt({ state: 'cancelled', outcome: 'stopped' });

    const result = await recordAttemptUsageBestEffort({
      attempt: cancelled,
      nowIso: NOW_ISO,
      attemptRepo: attemptRepo(cancelled),
      deps: { usage: throwingUsage(), usageLog },
    });

    expect(result.attempt.usage).toMatchObject({
      source: 'unavailable',
      reason: 'usage read failed',
    });
    expect(usageLog.rows[0]).toMatchObject({
      source: 'unavailable',
      model: null,
    });
  });

  it('leaves the row of an ended attempt to a later collection when nothing was measured', async () => {
    const usageLog = new UsageLogFake();

    const result = await recordAttemptUsageBestEffort({
      attempt: attempt(),
      nowIso: NOW_ISO,
      attemptRepo: attemptRepo(attempt()),
      deps: { usage: throwingUsage(), usageLog },
    });

    expect(result.attempt.usage?.source).toBe('unavailable');
    expect(usageLog.rows).toHaveLength(0);
  });

  it('keeps the measured usage when a later read fails', async () => {
    const measured = attempt({ usage: meteredUsage() });
    const repo = attemptRepo(measured);
    const spendLedger = new SpendLedgerFake();

    await recordAttemptUsageBestEffort({
      attempt: measured,
      nowIso: NOW_ISO,
      attemptRepo: repo,
      deps: { usage: throwingUsage(), spendLedger, isProxy: types.isProxy },
    });

    expect(repo.attempts.get('attempt-1')?.usage).toEqual(meteredUsage());
    expect(spendLedger.rows[0]).toMatchObject({ costUsd: 0.02 });
  });

  it('does not keep usage measured for another session', async () => {
    const other = attempt({ usage: meteredUsage({ sessionId: 'session-0' }) });

    const result = await recordAttemptUsageBestEffort({
      attempt: other,
      nowIso: NOW_ISO,
      attemptRepo: attemptRepo(other),
      deps: { usage: throwingUsage() },
    });

    expect(result.attempt.usage?.source).toBe('unavailable');
  });

  it('rebuilds the usage on the fresh record after a revision conflict', async () => {
    const fresh = attempt({ revision: 4, stopReason: 'length' });
    const repo = revisionCheckingRepo(fresh);

    const result = await recordAttemptUsageBestEffort({
      attempt: attempt({ revision: 3 }),
      nowIso: NOW_ISO,
      attemptRepo: repo,
      deps: { usage: measuringUsage() },
    });

    expect(result.gap).toBeUndefined();
    expect(repo.attempts.get('attempt-1')).toMatchObject({
      revision: 5,
      stopReason: 'length',
      usage: meteredUsage(),
    });
  });

  it('never writes the usage onto a record that moved to another session', async () => {
    const fresh = attempt({ revision: 4, sessionId: 'session-2' });
    const repo = revisionCheckingRepo(fresh);

    const result = await recordAttemptUsageBestEffort({
      attempt: attempt({ revision: 3 }),
      nowIso: NOW_ISO,
      attemptRepo: repo,
      deps: { usage: measuringUsage() },
    });

    expect(result.gap).toBe('usage not saved on the attempt record');
    expect(repo.attempts.get('attempt-1')).toEqual(fresh);
  });
});

describe('what a recording asks for and answers', () => {
  it('reads the usage of the attempt it was given, and dates the save', async () => {
    const usage = usagePort(async () => ({ outcome: 'read', usage: meteredUsage() }));
    const repo = attemptRepo(attempt());
    await recordAttemptUsageBestEffort({ attempt: attempt(), nowIso: NOW_ISO, attemptRepo: repo, deps: { usage: usage.port } });
    expect(usage.calls).toEqual([attempt()]);
    expect(repo.attempts.get('attempt-1')?.updatedAtIso).toBe(NOW_ISO);
  });

  it('returns an attempt without a session as it is, and reads nothing', async () => {
    const usage = usagePort(async () => ({ outcome: 'read', usage: meteredUsage() }));
    const sessionless = attempt({ sessionId: null });
    const result = await recordAttemptUsageBestEffort({ attempt: sessionless, nowIso: NOW_ISO, attemptRepo: attemptRepo(sessionless), deps: { usage: usage.port } });
    expect(result).toEqual({ attempt: sessionless, gap: undefined });
    expect(usage.calls).toEqual([]);
  });

  it('names no spend gap where no ledger is wired', async () => {
    const result = await recordAttemptUsageBestEffort({
      attempt: attempt(),
      nowIso: NOW_ISO,
      attemptRepo: attemptRepo(attempt()),
      deps: { usage: measuringUsage(), isProxy: types.isProxy },
    });
    expect(result.gap).toBeUndefined();
  });

  it('writes no usage row when the attempt cannot make one', async () => {
    const usageLog = new UsageLogFake();
    const unnamed = attempt({ workOrderId: '' });
    await recordAttemptUsageBestEffort({ attempt: unnamed, nowIso: NOW_ISO, attemptRepo: attemptRepo(unnamed), deps: { usage: measuringUsage(), usageLog } });
    expect(usageLog.rows).toEqual([]);
  });

  it('counts no spend for an attempt that is gone after a revision conflict', async () => {
    const spendLedger = new SpendLedgerFake();
    const result = await recordAttemptUsageBestEffort({
      attempt: attempt(),
      nowIso: NOW_ISO,
      attemptRepo: {
        ...attemptRepo(attempt()),
        saveAttempt: async () => { throw new AttemptRevisionConflictError('attempt-1', 1, 1); },
        findAttemptById: async () => null,
      },
      deps: { usage: measuringUsage(), spendLedger, isProxy: types.isProxy },
    });
    expect(result.gap).toBe('usage not saved on the attempt record');
    expect(spendLedger.rows).toEqual([]);
  });

  it('after a conflict writes no revision onto a fresh record that already holds the later measurement', async () => {
    const later = meteredUsage({ costUsd: 0.5, readAtIso: '2026-12-20T10:01:00.000Z' });
    const fresh = attempt({ revision: 4, usage: later });
    const repo = revisionCheckingRepo(fresh);
    const result = await recordAttemptUsageBestEffort({ attempt: attempt({ revision: 3 }), nowIso: NOW_ISO, attemptRepo: repo, deps: { usage: measuringUsage() } });
    expect(result).toEqual({ attempt: fresh, gap: undefined });
    expect(repo.attempts.get('attempt-1')).toEqual(fresh);
  });

  it('gives up at once when the store fails for another reason than a newer revision', async () => {
    let saves = 0;
    const result = await recordAttemptUsageBestEffort({
      attempt: attempt(),
      nowIso: NOW_ISO,
      attemptRepo: { ...attemptRepo(attempt()), saveAttempt: async () => { saves += 1; throw new Error('disk full'); } },
      deps: { usage: measuringUsage() },
    });
    expect(saves).toBe(1);
    expect(result.gap).toBe('usage not saved on the attempt record');
  });
});

describe('terminal attempt usage recording', () => {
  it('records both rows for a stopped attempt without changing its outcome', async () => {
    const repo = attemptRepo(attempt({ state: 'running' }));
    const usageLog = new UsageLogFake();
    const spendLedger = new SpendLedgerFake();
    const usage = usagePort(async () => ({
      outcome: 'read',
      usage: meteredUsage(),
    }));
    const useCase = new StopAttemptUseCase({
      attemptRepo: repo,
      journal: journal(),
      runner: terminatingRunner(),
      usage: usage.port,
      usageLog,
      spendLedger,
      isProxy: types.isProxy,
    });

    const result = await useCase.stopAttempt({
      attemptId: 'attempt-1',
      nowIso: NOW_ISO,
    });

    expect(result.outcome).toBe('terminated');
    if (result.outcome !== 'terminated') {
      throw new Error('expected a terminated stop');
    }
    expect(result.attempt.state).toBe('cancelled');
    expect(result.attempt.outcome).toBe('stopped');
    expect(result.attempt.usage).toEqual(meteredUsage());
    expect(repo.attempts.get('attempt-1')?.usage).toEqual(meteredUsage());
    expect(usageLog.rows).toHaveLength(1);
    expect(usageLog.rows[0]).toMatchObject({
      attemptId: 'attempt-1',
      outcome: 'stopped',
    });
    expect(spendLedger.rows).toHaveLength(1);
    expect(spendLedger.rows[0]).toMatchObject({
      attemptId: 'attempt-1',
      model: 'openai/gpt-6-luna',
    });
  });

  it.each(['refuse', 'throw'] as const)(
    'journals a %s spend-ledger gap for a stopped attempt without changing its outcome',
    async (mode) => {
      const repo = attemptRepo(attempt({ state: 'running' }));
      const actionJournal = journal();
      const usage = usagePort(async () => ({
        outcome: 'read',
        usage: meteredUsage(),
      }));
      const useCase = new StopAttemptUseCase({
        attemptRepo: repo,
        journal: actionJournal,
        runner: terminatingRunner(),
        usage: usage.port,
        usageLog: new UsageLogFake(),
        spendLedger: new SpendLedgerFake(mode),
        isProxy: types.isProxy,
      });

      const result = await useCase.stopAttempt({
        attemptId: 'attempt-1',
        nowIso: NOW_ISO,
      });

      expect(result.outcome).toBe('terminated');
      const completed = actionJournal.entries.find(
        (entry) => entry.action === 'stop' && entry.status === 'completed',
      );
      expect(completed?.detail).toContain(
        `spend ledger gap: ${SPEND_LEDGER_GAPS[mode]}`,
      );
    },
  );

  it('journals the gap when a stopped attempt cannot be saved with its usage', async () => {
    const base = attemptRepo(attempt({ state: 'running' }));
    const repo = {
      ...base,
      async saveAttempt(record: AttemptRecord) {
        if (record.usage) {
          throw new Error('save failed');
        }
        await base.saveAttempt(record);
      },
    };
    const actionJournal = journal();
    const spendLedger = new SpendLedgerFake();
    const useCase = new StopAttemptUseCase({
      attemptRepo: repo,
      journal: actionJournal,
      runner: terminatingRunner(),
      usage: measuringUsage(),
      spendLedger,
      isProxy: types.isProxy,
    });

    const result = await useCase.stopAttempt({
      attemptId: 'attempt-1',
      nowIso: NOW_ISO,
    });

    expect(result.outcome).toBe('terminated');
    expect(spendLedger.rows).toHaveLength(1);
    expect(actionJournal.entries.at(-1)?.detail).toBe(
      'Session terminated and termination receipt recorded; usage not saved on the attempt record',
    );
  });

  it('leaves the usage of a record alone that was collected while it was being stopped', async () => {
    const repo = revisionCheckingRepo(attempt({ state: 'running' }));
    const usage = usagePort(async () => ({ outcome: 'read', usage: meteredUsage() }));
    const collected = attempt({ state: 'ended', outcome: 'done', completionReceipt: receipt() });
    const result = await new StopAttemptUseCase({
      attemptRepo: repo,
      journal: journal(),
      runner: {
        async stopSession() {
          repo.attempts.set('attempt-1', { ...collected, revision: 7 });
          return { outcome: 'terminated' as const, receipt: receipt() };
        },
      } as unknown as ExecutionRunnerPort,
      usage: usage.port,
    }).stopAttempt({ attemptId: 'attempt-1', nowIso: NOW_ISO });
    expect(result.outcome).toBe('terminated');
    expect(usage.calls).toEqual([]);
    expect(repo.attempts.get('attempt-1')).toEqual({ ...collected, revision: 7 });
  });

  it('releases capacity and ends the process tree before the usage read of a stop', async () => {
    const order: string[] = [];
    const useCase = new StopAttemptUseCase({
      attemptRepo: attemptRepo(attempt({ state: 'running' })),
      journal: {
        ...journal(),
        async releaseCapacityReservation() {
          order.push('release');
          return true;
        },
      },
      runner: terminatingRunner(),
      processTreeTermination: {
        async terminateWorktreeProcesses() {
          order.push('process tree');
          return { outcome: 'terminated' as const, killed: 0 };
        },
      },
      usage: usagePort(async () => {
        order.push('usage');
        return { outcome: 'read', usage: meteredUsage() };
      }).port,
    });

    await useCase.stopAttempt({ attemptId: 'attempt-1', nowIso: NOW_ISO });

    expect(order).toEqual(['process tree', 'release', 'usage']);
  });

  it('keeps one spend row when a refused collection is retried and succeeds', async () => {
    const repo = attemptRepo(attempt());
    const spendLedger = new SpendLedgerFake();
    const actionJournal = journal();
    const deps = {
      attemptRepo: repo,
      journal: actionJournal,
      usage: measuringUsage(),
      spendLedger,
      isProxy: types.isProxy,
    };
    await new CollectAttemptArtifactsUseCase({
      ...deps,
      artifactPort: sealRefusingArtifactPort(),
    }).collectAttemptArtifacts(collectRequest());
    const sealing = sealRefusingArtifactPort();
    const retried = await new CollectAttemptArtifactsUseCase({
      ...deps,
      artifactPort: {
        collectCompletedAttemptArtifacts: (request) =>
          sealing.collectCompletedAttemptArtifacts(request),
      } as AttemptArtifactPort,
    }).collectAttemptArtifacts(collectRequest());

    expect(retried.outcome).toBe('collected');
    expect(repo.attempts.get('attempt-1')?.state).toBe('collected');
    expect(spendLedger.rows).toHaveLength(1);
    expect(actionJournal.entries.at(-1)?.detail).toBe('usage read');
  });

  it('records both rows for a collection-refused attempt without changing its outcome', async () => {
    const repo = attemptRepo(attempt());
    const usageLog = new UsageLogFake();
    const spendLedger = new SpendLedgerFake();
    const usage = usagePort(async () => ({
      outcome: 'read',
      usage: meteredUsage(),
    }));
    const useCase = new CollectAttemptArtifactsUseCase({
      attemptRepo: repo,
      journal: journal(),
      artifactPort: refusingArtifactPort(),
      usage: usage.port,
      usageLog,
      spendLedger,
      isProxy: types.isProxy,
    });

    const result = await useCase.collectAttemptArtifacts(collectRequest());

    expect(result).toEqual({
      outcome: 'refused',
      reason: 'worktree detached unexpectedly',
    });
    expect(repo.attempts.get('attempt-1')?.usage).toEqual(meteredUsage());
    expect(repo.attempts.get('attempt-1')?.state).toBe('ended');
    expect(usageLog.rows).toHaveLength(1);
    expect(usageLog.rows[0]).toMatchObject({
      attemptId: 'attempt-1',
      source: 'opencode-db',
    });
    expect(spendLedger.rows).toHaveLength(1);
    expect(spendLedger.rows[0]).toMatchObject({
      attemptId: 'attempt-1',
      model: 'openai/gpt-6-luna',
    });
  });

  it('records both rows and journals the gap when a refused attempt cannot be saved', async () => {
    const seed = attempt();
    const repo = {
      ...attemptRepo(seed),
      async saveAttempt() {
        throw new Error('save failed');
      },
    };
    const actionJournal = journal();
    const usageLog = new UsageLogFake();
    const spendLedger = new SpendLedgerFake();
    const usage = usagePort(async () => ({
      outcome: 'read',
      usage: meteredUsage(),
    }));
    const useCase = new CollectAttemptArtifactsUseCase({
      attemptRepo: repo,
      journal: actionJournal,
      artifactPort: refusingArtifactPort(),
      usage: usage.port,
      usageLog,
      spendLedger,
      isProxy: types.isProxy,
    });

    const result = await useCase.collectAttemptArtifacts(collectRequest());

    expect(result).toEqual({
      outcome: 'refused',
      reason: 'worktree detached unexpectedly',
    });
    expect(usageLog.rows).toHaveLength(1);
    expect(spendLedger.rows).toHaveLength(1);
    expect(actionJournal.entries.map((entry) => entry.detail)).toEqual([
      'usage not saved on the attempt record',
    ]);
  });

  it.each(['refuse', 'throw'] as const)(
    'journals a %s spend-ledger gap for a collection-refused attempt without changing its outcome',
    async (mode) => {
      const repo = attemptRepo(attempt());
      const actionJournal = journal();
      const usage = usagePort(async () => ({
        outcome: 'read',
        usage: meteredUsage(),
      }));
      const useCase = new CollectAttemptArtifactsUseCase({
        attemptRepo: repo,
        journal: actionJournal,
        artifactPort: refusingArtifactPort(),
        usage: usage.port,
        usageLog: new UsageLogFake(),
        spendLedger: new SpendLedgerFake(mode),
        isProxy: types.isProxy,
      });

      const result = await useCase.collectAttemptArtifacts(collectRequest());

      expect(result).toEqual({
        outcome: 'refused',
        reason: 'worktree detached unexpectedly',
      });
      const refused = actionJournal.entries.find(
        (entry) => entry.action === 'collect' && entry.status === 'refused',
      );
      expect(refused?.detail).toContain(
        `spend ledger gap: ${SPEND_LEDGER_GAPS[mode]}`,
      );
    },
  );

  it.each(['read', 'append'] as const)(
    'returns the original refusal when the gap journal %s throws',
    async (throwOn) => {
      const repo = attemptRepo(attempt());
      const usage = usagePort(async () => ({
        outcome: 'read',
        usage: meteredUsage(),
      }));
      const useCase = new CollectAttemptArtifactsUseCase({
        attemptRepo: repo,
        journal: throwingJournal(throwOn),
        artifactPort: refusingArtifactPort(),
        usage: usage.port,
        usageLog: new UsageLogFake(),
        spendLedger: new SpendLedgerFake('refuse'),
        isProxy: types.isProxy,
      });

      await expect(
        useCase.collectAttemptArtifacts(collectRequest()),
      ).resolves.toEqual({
        outcome: 'refused',
        reason: 'worktree detached unexpectedly',
      });
    },
  );

  it('records both rows when the artifact manifest seal refuses collection', async () => {
    const repo = attemptRepo(attempt());
    const usageLog = new UsageLogFake();
    const spendLedger = new SpendLedgerFake();
    const usage = usagePort(async () => ({
      outcome: 'read',
      usage: meteredUsage(),
    }));
    const useCase = new CollectAttemptArtifactsUseCase({
      attemptRepo: repo,
      journal: journal(),
      artifactPort: sealRefusingArtifactPort(),
      usage: usage.port,
      usageLog,
      spendLedger,
      isProxy: types.isProxy,
    });

    const result = await useCase.collectAttemptArtifacts(collectRequest());

    expect(result).toEqual({
      outcome: 'refused',
      reason: 'Artifact manifest not sealed: manifest seal failed',
    });
    expect(repo.attempts.get('attempt-1')?.usage).toEqual(meteredUsage());
    expect(repo.attempts.get('attempt-1')?.state).toBe('ended');
    expect(usageLog.rows).toHaveLength(1);
    expect(spendLedger.rows).toHaveLength(1);
  });

  it.each([
    ['an invalid artifact path', { expectedArtifacts: ['../outside'] }, {}],
    ['a receipt of another session', { completionReceipt: { ...receipt(), sessionId: 'session-9' } }, {}],
    ['another worktree', { worktreePath: '/lanes/other' }, {}],
    ['another base commit', { baseCommit: 'fff999' }, {}],
    ['a changed recorded host', {}, { runnerForAttempt: { runnerForAttempt: () => ({ ok: false, reason: 'host changed' }) } }],
  ] as const)('records an ended attempt refused for %s once', async (_name, request, extraDeps) => {
    const repo = attemptRepo(attempt());
    const spendLedger = new SpendLedgerFake();
    const usage = usagePort(async () => ({ outcome: 'read', usage: meteredUsage() }));
    const result = await new CollectAttemptArtifactsUseCase({
      attemptRepo: repo,
      journal: journal(),
      artifactPort: refusingArtifactPort(),
      usage: usage.port,
      spendLedger,
      isProxy: types.isProxy,
      ...extraDeps,
    } as never).collectAttemptArtifacts({ ...collectRequest(), ...request });

    expect(result.outcome).toBe('refused');
    expect(usage.calls).toHaveLength(1);
    expect(repo.attempts.get('attempt-1')?.usage).toEqual(meteredUsage());
    expect(spendLedger.rows).toHaveLength(1);
  });

  it.each(['running', 'collected', 'cancelled'] as const)(
    'leaves a %s attempt alone when its collection is refused',
    async (state) => {
      const seed = attempt({ state });
      const repo = attemptRepo(seed);
      const usage = usagePort(async () => ({ outcome: 'read', usage: meteredUsage() }));
      const result = await new CollectAttemptArtifactsUseCase({
        attemptRepo: repo,
        journal: journal(),
        artifactPort: refusingArtifactPort(),
        usage: usage.port,
      }).collectAttemptArtifacts(collectRequest());

      expect(result.outcome).toBe('refused');
      expect(usage.calls).toEqual([]);
      expect(repo.attempts.get('attempt-1')).toBe(seed);
    },
  );

  it('skips a session-less collection refusal cleanly', async () => {
    const repo = attemptRepo(attempt({ sessionId: null }));
    const usageLog = new UsageLogFake();
    const spendLedger = new SpendLedgerFake();
    const usage = usagePort(async () => ({
      outcome: 'read',
      usage: meteredUsage(),
    }));
    const useCase = new CollectAttemptArtifactsUseCase({
      attemptRepo: repo,
      journal: journal(),
      artifactPort: refusingArtifactPort(),
      usage: usage.port,
      usageLog,
      spendLedger,
      isProxy: types.isProxy,
    });

    const result = await useCase.collectAttemptArtifacts(collectRequest());

    expect(result).toEqual({
      outcome: 'refused',
      reason: 'worktree detached unexpectedly',
    });
    expect(usage.calls).toHaveLength(0);
    expect(usageLog.rows).toHaveLength(0);
    expect(spendLedger.rows).toHaveLength(0);
  });
});

describe('usage after a revision conflict', () => {
  const EARLIER = '2026-12-20T09:59:00.000Z';
  const LATER = '2026-12-20T10:01:00.000Z';
  const dearer = (readAtIso = NOW_ISO) =>
    meteredUsage({ costUsd: 0.5, tokensInput: 9000, model: 'openai/gpt-6-sol', readAtIso });
  const unavailable: ReadUsageResult = {
    outcome: 'unavailable',
    usage: meteredUsage({
      source: 'unavailable',
      costUsd: null,
      tokensInput: null,
      model: null,
      readAtIso: LATER,
      reason: 'server away',
    }),
  };

  function collectingPort(): AttemptArtifactPort {
    const sealing = sealRefusingArtifactPort();
    return {
      collectCompletedAttemptArtifacts: (request) =>
        sealing.collectCompletedAttemptArtifacts(request),
    } as AttemptArtifactPort;
  }

  /** A path that records usage while another writer saves `fresh` during the usage read. */
  async function race(
    path: 'stop' | 'refused collection' | 'collection',
    fresh: Partial<AttemptRecord>,
    read: ReadUsageResult,
  ) {
    const repo = revisionCheckingRepo(
      attempt({ state: path === 'stop' ? 'running' : 'ended' }),
    );
    const usageLog = new UsageLogFake();
    const spendLedger = new SpendLedgerFake();
    const actionJournal = journal();
    const deps = {
      attemptRepo: repo,
      journal: actionJournal,
      usage: usagePort(async () => {
        const stored = repo.attempts.get('attempt-1')!;
        repo.attempts.set('attempt-1', {
          ...stored,
          ...fresh,
          revision: (stored.revision ?? 0) + 1,
        });
        return read;
      }).port,
      usageLog,
      spendLedger,
      isProxy: types.isProxy,
    };
    if (path === 'stop') {
      await new StopAttemptUseCase({ ...deps, runner: terminatingRunner() }).stopAttempt({
        attemptId: 'attempt-1',
        nowIso: NOW_ISO,
      });
    } else {
      await new CollectAttemptArtifactsUseCase({
        ...deps,
        artifactPort: path === 'collection' ? collectingPort() : refusingArtifactPort(),
      }).collectAttemptArtifacts(collectRequest());
    }
    return {
      stored: repo.attempts.get('attempt-1')!,
      usageRow: usageLog.rows[0],
      spendRow: spendLedger.rows[0],
      rows: [usageLog.rows.length, spendLedger.rows.length],
      detail: actionJournal.entries.at(-1)?.detail,
    };
  }

  const PATHS = ['stop', 'refused collection', 'collection'] as const;

  it.each(PATHS)('a %s keeps the fresh measurement when its own read is unavailable', async (path) => {
    const result = await race(path, { usage: dearer() }, unavailable);
    expect(result.stored.usage).toEqual(dearer());
    expect(result.rows).toEqual([1, 1]);
    expect(result.usageRow).toMatchObject({ costUsd: 0.5, source: 'opencode-db' });
    expect(result.spendRow).toMatchObject({ costUsd: 0.5, tokensInput: 9000, model: 'openai/gpt-6-sol' });
    expect(result.detail ?? '').not.toContain('unavailable');
  });

  it.each(
    PATHS.flatMap((path) => [
      { path, freshAt: LATER, costUsd: 0.5 },
      { path, freshAt: EARLIER, costUsd: 0.02 },
    ]),
  )('a $path writes its rows from the saved record, which holds the later measurement (fresh at $freshAt)', async ({ path, freshAt, costUsd }) => {
    const result = await race(path, { usage: dearer(freshAt) }, { outcome: 'read', usage: meteredUsage() });
    expect(result.stored.usage?.costUsd).toBe(costUsd);
    expect(result.rows).toEqual([1, 1]);
    expect(result.usageRow?.costUsd).toBe(costUsd);
    expect(result.spendRow?.costUsd).toBe(costUsd);
  });

  it.each(PATHS)('a %s leaves a record of another session without usage when it had none', async (path) => {
    const result = await race(path, { sessionId: 'session-2' }, { outcome: 'read', usage: meteredUsage() });
    expect(result.stored.usage ?? null).toBeNull();
    expect(result.spendRow).toBeUndefined();
  });

  it('a collection without a conflict keeps the measurement it started from when its read is unavailable', async () => {
    const repo = revisionCheckingRepo(attempt({ usage: dearer() }));
    const spendLedger = new SpendLedgerFake();
    const actionJournal = journal();
    const result = await new CollectAttemptArtifactsUseCase({
      attemptRepo: repo,
      journal: actionJournal,
      artifactPort: collectingPort(),
      usage: usagePort(async () => unavailable).port,
      spendLedger,
      isProxy: types.isProxy,
    }).collectAttemptArtifacts(collectRequest());
    expect(result.outcome).toBe('collected');
    expect(repo.attempts.get('attempt-1')?.usage).toEqual(dearer());
    expect(spendLedger.rows[0]).toMatchObject({ costUsd: 0.5 });
    expect(actionJournal.entries.at(-1)?.detail).toBe('usage read');
  });

  it.each(PATHS)('a %s writes no usage of its session onto a record of another session', async (path) => {
    const foreign = dearer();
    const usage = { ...foreign, sessionId: 'session-2' };
    const result = await race(path, { sessionId: 'session-2', usage }, { outcome: 'read', usage: meteredUsage() });
    expect(result.stored.usage).toEqual(usage);
    expect(result.spendRow?.costUsd ?? 0.5).toBe(0.5);
  });

  it.each(PATHS)('a %s never records usage that names another session, and journals it', async (path) => {
    const foreign: ReadUsageResult = { outcome: 'read', usage: { ...dearer(LATER), sessionId: 'session-2' } };
    const kept = await race(path, { usage: meteredUsage() }, foreign);
    expect(kept.stored.usage).toEqual(meteredUsage());
    expect(kept.spendRow?.costUsd).toBe(0.02);
    expect(kept.detail).toContain('usage names another session, not recorded');
    const none = await race(path, {}, foreign);
    expect(none.stored.usage).toMatchObject({ source: 'unavailable', sessionId: 'session-1', costUsd: null });
    expect(none.spendRow).toBeUndefined();
    expect(none.detail).toContain('usage names another session, not recorded');
  });

  it('writes no row from stored usage of another session', async () => {
    const usageLog = new UsageLogFake();
    const spendLedger = new SpendLedgerFake();
    const stored = attempt({ state: 'cancelled', usage: meteredUsage({ sessionId: 'session-0' }) });
    const result = await recordAttemptUsageBestEffort({
      attempt: stored,
      nowIso: NOW_ISO,
      attemptRepo: attemptRepo(stored),
      deps: { usageLog, spendLedger, isProxy: types.isProxy },
    });
    expect(result.gap).toBe('usage names another session, not recorded');
    expect([usageLog.rows, spendLedger.rows]).toEqual([[], []]);
  });

  it('keeps trying while other writers move the record, then names the gap', async () => {
    for (const [conflicts, saves] of [[2, true], [3, false]] as const) {
      const base = attemptRepo(attempt({ state: 'cancelled' }));
      let left: number = conflicts;
      const spendLedger = new SpendLedgerFake();
      const result = await recordAttemptUsageBestEffort({
        attempt: attempt({ state: 'cancelled' }),
        nowIso: NOW_ISO,
        attemptRepo: {
          ...base,
          async saveAttempt(record) {
            if (left > 0) {
              left -= 1;
              throw new AttemptRevisionConflictError(record.id, 1, 1);
            }
            await base.saveAttempt(record);
          },
        },
        deps: { usage: measuringUsage(), spendLedger, isProxy: types.isProxy },
      });
      expect(result.gap).toBe(saves ? undefined : 'usage not saved on the attempt record');
      // No saved record holds the usage in the second case: the spend is still counted once.
      expect(spendLedger.rows).toHaveLength(1);
    }
  });
});
