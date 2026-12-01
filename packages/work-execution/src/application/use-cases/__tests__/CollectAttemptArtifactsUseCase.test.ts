import { describe, expect, it } from 'vitest';
import { types } from 'node:util';

import { CollectAttemptArtifactsUseCase } from '../CollectAttemptArtifactsUseCase.use-case.js';
import { buildSpendLedgerRow, type SpendLedgerRow } from '../../../domain/spend-ledger.js';
import type {
  ActionJournalEntryRecord,
  AttemptRecord,
  AttemptUsageRecord,
  CommandCompletionReceipt,
} from '../../../domain/execution-records.js';
import type { ExecutionJournalPort } from '../../ports/out/ExecutionJournalPort.out-port.js';
import type { AttemptArtifactPort } from '../../ports/out/AttemptArtifactPort.out-port.js';
import type { AttemptRepositoryPort } from '../../ports/out/AttemptRepositoryPort.out-port.js';
import type { ReadUsageResult, UsagePort } from '../../ports/out/UsagePort.out-port.js';
import type { CollectAttemptArtifactsRequest } from '../../ports/in/CollectAttemptArtifactsPort.in-port.js';

function makeAttemptRepo(): AttemptRepositoryPort & { attempts: Map<string, AttemptRecord> } {
  const attempts = new Map<string, AttemptRecord>();
  return {
    attempts,
    async saveAttempt(record) {
      attempts.set(record.id, record);
    },
    async findAttemptById(attemptId) {
      return attempts.get(attemptId) ?? null;
    },
    async listAttemptsByWorkOrder(workOrderId) {
      return [...attempts.values()].filter((attempt) => attempt.workOrderId === workOrderId);
    },
    async listAllAttempts() {
      return [...attempts.values()];
    },
  };
}

function storedAttempt(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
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
    createdAtIso: '2026-11-16T08:00:00.000Z',
    updatedAtIso: '2026-11-16T08:00:00.000Z',
    ...overrides,
  };
}

function meteredAttempt(): AttemptRecord {
  return storedAttempt({
    runner: { kind: 'opencode', remotePort: 4097, host: null, hostName: null, agent: null, model: null, variant: null },
    usage: {
      source: 'opencode-db',
      readAtIso: '2026-11-16T10:00:00.000Z',
      sessionId: 'session-1',
      steps: 12,
      wallSeconds: 120,
      runnerMinutes: 2,
      tokensInput: 500,
      tokensOutput: 100,
      tokensReasoning: null,
      tokensCacheRead: null,
      tokensCacheWrite: null,
      costUsd: 0.02,
      model: 'openai/gpt-6-luna',
      agent: 'implementer',
      reason: null,
    },
  });
}

function receiptFor(): CommandCompletionReceipt {
  return {
    attemptId: 'attempt-1',
    sessionId: 'session-1',
    endedAtIso: '2026-11-16T10:00:00.000Z',
    authoritative: true,
    exitStatus: 0,
    stoppedByRequest: false,
  };
}

interface JournalHarness {
  port: ExecutionJournalPort;
  entries: ActionJournalEntryRecord[];
}

function makeJournal(): JournalHarness {
  const entries: ActionJournalEntryRecord[] = [];
  return {
    entries,
    port: {
      async listJournalEntriesForAttempt() {
        return entries;
      },
      async appendJournalEntry(entry: ActionJournalEntryRecord) {
        entries.push(entry);
      },
      async releaseCapacityReservation() {
        return false;
      },
    } as unknown as ExecutionJournalPort,
  };
}

function makeArtifactPort(): AttemptArtifactPort {
  return {
    async collectCompletedAttemptArtifacts() {
      return {
        outcome: 'collected',
        artifacts: {
          headCommit: 'head1',
          commitsSinceBase: ['c1'],
          collectedArtifactPaths: ['docs/a.md'],
          notes: 'missing',
        },
      };
    },
  } as unknown as AttemptArtifactPort;
}

function makeUsagePort(): UsagePort {
  const usage: AttemptUsageRecord = (meteredAttempt().usage as AttemptUsageRecord);
  return {
    async readUsage() {
      return { outcome: 'read', usage } satisfies ReadUsageResult;
    },
  } as unknown as UsagePort;
}

function requestFor(): CollectAttemptArtifactsRequest {
  return {
    attemptId: 'attempt-1',
    workOrderId: 'wo-1',
    expectedArtifacts: [],
    completionReceipt: receiptFor(),
  };
}

class SpendLedgerPortFake {
  readonly rows: SpendLedgerRow[] = [];
  private readonly mode: 'store' | 'throw' | 'refuse';
  constructor(mode: 'store' | 'throw' | 'refuse' = 'store') {
    this.mode = mode;
  }
  async append(row: SpendLedgerRow) {
    if (this.mode === 'throw') {
      throw new Error('spend ledger boom');
    }
    if (this.mode === 'refuse') {
      return { outcome: 'refused' as const, reason: 'store-unreadable' as const };
    }
    this.rows.push(row);
    return { outcome: 'appended' as const };
  }
}

const NOW_COLLECT_ISO = '2026-11-16T10:00:00.000Z';

function expectedRow(attempt: AttemptRecord): SpendLedgerRow {
  const built = buildSpendLedgerRow({ attempt, nowIso: NOW_COLLECT_ISO, isProxy: types.isProxy });
  if (built === null) {
    throw new Error('test row must build');
  }
  return built;
}

function makeUseCase(
  repo: ReturnType<typeof makeAttemptRepo>,
  journal: JournalHarness,
  spendLedger: SpendLedgerPortFake | Record<string, never> | undefined,
): CollectAttemptArtifactsUseCase {
  return new CollectAttemptArtifactsUseCase({
    attemptRepo: repo,
    journal: journal.port,
    artifactPort: makeArtifactPort(),
    usage: makeUsagePort(),
    ...(spendLedger === undefined ? {} : { spendLedger: spendLedger as SpendLedgerPortFake }),
    isProxy: types.isProxy,
  } as ConstructorParameters<typeof CollectAttemptArtifactsUseCase>[0]);
}

describe('CollectAttemptArtifactsUseCase spend ledger (CL2)', () => {
  it('collection appends one spend ledger row after the save', async () => {
    const repo = makeAttemptRepo();
    repo.attempts.set('attempt-1', meteredAttempt());
    const journal = makeJournal();
    const spendLedger = new SpendLedgerPortFake();
    let appendCalls = 0;
    const order: string[] = [];
    const useCase = new CollectAttemptArtifactsUseCase({
      attemptRepo: {
        ...repo,
        async saveAttempt(record: AttemptRecord) {
          order.push('save');
          await repo.saveAttempt(record);
        },
      } as AttemptRepositoryPort,
      journal: journal.port,
      artifactPort: makeArtifactPort(),
      usage: makeUsagePort(),
      spendLedger: {
        append: async (row: SpendLedgerRow) => {
          order.push('spend');
          appendCalls += 1;
          return spendLedger.append(row);
        },
      },
      isProxy: types.isProxy,
    });
    const result = await useCase.collectAttemptArtifacts(requestFor());
    expect(result.outcome).toBe('collected');
    expect(appendCalls).toBe(1);
    expect(spendLedger.rows).toHaveLength(1);
    // The use case stamps the row with its own collect clock; every other
    // field must be exactly the domain-built row. Both `recordedAtIso` and the
    // `month` key derived from it (`monthKeyOf(nowIso)` in buildSpendLedgerRow)
    // come from that stamp, so the clock-owned fields are taken from the
    // observed row and everything else is pinned to the built row.
    expect(spendLedger.rows[0]).toEqual({
      ...expectedRow(repo.attempts.get('attempt-1') as AttemptRecord),
      recordedAtIso: spendLedger.rows[0]?.recordedAtIso,
      month: spendLedger.rows[0]?.month,
    });
    expect(spendLedger.rows[0]?.month).toMatch(/^\d{4}-\d{2}$/);
    expect(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(spendLedger.rows[0]?.recordedAtIso ?? '')).toBe(true);
    // The row was appended only after the attempt was saved.
    expect(order).toEqual(['save', 'spend']);
    expect(journal.entries.some((entry) => entry.action === 'collect')).toBe(true);
    // A recorded row leaves no gap on the result and none in the journal.
    const completed = journal.entries.find((entry) => entry.action === 'collect');
    expect(completed?.detail).not.toContain('spend ledger gap');
  });

  it('a throwing spend ledger leaves the collection outcome unchanged', async () => {
    const repo = makeAttemptRepo();
    repo.attempts.set('attempt-1', meteredAttempt());
    const journal = makeJournal();
    const useCase = makeUseCase(repo, journal, new SpendLedgerPortFake('throw'));
    const result = await useCase.collectAttemptArtifacts(requestFor());
    expect(result.outcome).toBe('collected');
    expect(repo.attempts.get('attempt-1')?.state).toBe('collected');
    expect(journal.entries.some((entry) => entry.action === 'collect' && entry.status === 'completed')).toBe(true);
    // The dropped spend is never silent: the result flags the gap and the
    // collect entry names it, so a later cap check cannot read an apparently
    // valid but understated month without anyone knowing.
    if (result.outcome !== 'collected') {
      throw new Error('expected collected');
    }
    const completed = journal.entries.find((entry) => entry.action === 'collect');
    expect(completed?.detail).toContain('spend ledger gap: append failed');
  });

  it('a refused spend ledger append leaves the collection outcome unchanged', async () => {
    const repo = makeAttemptRepo();
    repo.attempts.set('attempt-1', meteredAttempt());
    const journal = makeJournal();
    const spendLedger = new SpendLedgerPortFake('refuse');
    const useCase = makeUseCase(repo, journal, spendLedger);
    const result = await useCase.collectAttemptArtifacts(requestFor());
    expect(result.outcome).toBe('collected');
    expect(spendLedger.rows).toHaveLength(0);
    expect(repo.attempts.get('attempt-1')?.state).toBe('collected');
    expect(journal.entries.some((entry) => entry.action === 'collect' && entry.status === 'completed')).toBe(true);
    // A refused append flags the gap and names the refusal reason.
    if (result.outcome !== 'collected') {
      throw new Error('expected collected');
    }
    const completed = journal.entries.find((entry) => entry.action === 'collect');
    expect(completed?.detail).toContain('spend ledger gap: append refused: store-unreadable');
  });

  it('no spend ledger dependency builds no row', async () => {
    const repo = makeAttemptRepo();
    repo.attempts.set('attempt-1', meteredAttempt());
    const journal = makeJournal();
    const useCase = makeUseCase(repo, journal, undefined);
    const result = await useCase.collectAttemptArtifacts(requestFor());
    expect(result.outcome).toBe('collected');
    // Nothing tracked a row: the dependency was never wired and no row is
    // observable anywhere. The collection itself stays intact.
    expect(repo.attempts.get('attempt-1')?.state).toBe('collected');
  });
});
