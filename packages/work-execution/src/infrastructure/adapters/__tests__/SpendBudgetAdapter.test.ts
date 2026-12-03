import { describe, expect, it } from 'vitest';
import { types } from 'node:util';

import { buildSpendLedgerRow, type SpendLedgerRow } from '../../../domain/spend-ledger.js';
import type { SpendLedgerReadMonthResult, SpendLedgerPort } from '../../../application/ports/out/SpendLedgerPort.out-port.js';
import type { AttemptRecord } from '../../../domain/execution-records.js';
import { SpendBudgetAdapter } from '../SpendBudgetAdapter.adapter.js';

const NOW_ISO = '2026-11-16T09:05:00.000Z';

function attempt(id: string, costUsd: number | null, runnerKind: 'opencode' | 'agy'): AttemptRecord {
  return {
    id,
    workOrderId: 'wo-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/lanes/run-1/attempt-1',
    baseCommit: 'abc123',
    state: 'collected',
    outcome: 'done',
    briefDigest: null,
    briefPackagePath: null,
    sessionId: null,
    completionReceipt: null,
    artifacts: null,
    runner: { kind: runnerKind, remotePort: null, host: null, hostName: null, agent: null, model: null, variant: null },
    usage: {
      source: 'opencode-db',
      readAtIso: NOW_ISO,
      sessionId: null,
      steps: 3,
      wallSeconds: 60,
      runnerMinutes: 1,
      tokensInput: 10,
      tokensOutput: 5,
      tokensReasoning: null,
      tokensCacheRead: null,
      tokensCacheWrite: null,
      costUsd,
      model: 'openai/gpt-6-luna',
      agent: null,
      reason: null,
    },
    createdAtIso: NOW_ISO,
    updatedAtIso: NOW_ISO,
  };
}

function row(id = 'attempt-1', costUsd: number | null = 0.01, runnerKind: 'opencode' | 'agy' = 'opencode'): SpendLedgerRow {
  const built = buildSpendLedgerRow({ attempt: attempt(id, costUsd, runnerKind), nowIso: NOW_ISO, isProxy: types.isProxy });
  if (built === null) {
    throw new Error('test row must build');
  }
  return built;
}

class LedgerFake implements Partial<SpendLedgerPort> {
  readonly rows: SpendLedgerRow[];
  readCalls = 0;
  constructor(
    private readonly result: () => SpendLedgerReadMonthResult,
    rows: SpendLedgerRow[] = [],
  ) {
    this.rows = rows;
  }
  async append(): Promise<never> {
    throw new Error('not used in this test');
  }
  async readMonth(month: string): Promise<SpendLedgerReadMonthResult> {
    this.readCalls += 1;
    expect(month).toBe('2026-11');
    return this.result();
  }
}

function adapterWith(rows: SpendLedgerRow[], monthlyUsd = 0.05): { adapter: SpendBudgetAdapter; ledger: LedgerFake } {
  const ledger = new LedgerFake(() => ({ outcome: 'read', rows }), rows);
  return {
    adapter: new SpendBudgetAdapter({
      ledger: ledger as SpendLedgerPort,
      budgets: [{ provider: 'openai', monthlyUsd }],
    }),
    ledger,
  };
}

describe('SpendBudgetAdapter', () => {
  it('a provider with no configured budget is checked without reading the ledger', async () => {
    const ledger = new LedgerFake(() => {
      throw new Error('the ledger must never be read for an unmetered provider');
    });
    const adapter = new SpendBudgetAdapter({
      ledger: ledger as SpendLedgerPort,
      budgets: [{ provider: 'other-provider', monthlyUsd: 5 }],
    });
    await expect(adapter.checkProvider({ provider: 'openai', nowIso: NOW_ISO })).resolves.toEqual({ allowed: true });
    expect(ledger.readCalls).toBe(0);
  });

  it('a provider whose metered spend equals its cap is refused budget-exhausted', async () => {
    // Two metered rows of 0.025 sum to exactly the 0.05 cap.
    const rows = [row('attempt-1', 0.025), row('attempt-2', 0.025)];
    const { adapter, ledger } = adapterWith(rows);
    await expect(adapter.checkProvider({ provider: 'openai', nowIso: NOW_ISO })).resolves.toEqual({
      allowed: false,
      reason: 'budget-exhausted',
    });
    expect(ledger.readCalls).toBe(1);
  });

  it('an unreadable ledger with a configured budget is refused budget-unknown', async () => {
    const ledger = new LedgerFake(() => ({ outcome: 'unreadable', reason: 'store-unreadable' }));
    const adapter = new SpendBudgetAdapter({
      ledger: ledger as SpendLedgerPort,
      budgets: [{ provider: 'openai', monthlyUsd: 5 }],
    });
    await expect(adapter.checkProvider({ provider: 'openai', nowIso: NOW_ISO })).resolves.toEqual({
      allowed: false,
      reason: 'budget-unknown',
    });
    expect(ledger.readCalls).toBe(1);
  });

  it('a ledger port that throws is refused budget-unknown', async () => {
    const ledger = new LedgerFake(() => {
      throw new Error('ledger boom');
    });
    const adapter = new SpendBudgetAdapter({
      ledger: ledger as SpendLedgerPort,
      budgets: [{ provider: 'openai', monthlyUsd: 5 }],
    });
    await expect(adapter.checkProvider({ provider: 'openai', nowIso: NOW_ISO })).resolves.toEqual({
      allowed: false,
      reason: 'budget-unknown',
    });
    expect(ledger.readCalls).toBe(1);
  });

  it('plan-estimate cost never counts toward the cap', async () => {
    // Agy rows are plan estimates: far above the cap in total, yet never spend.
    const rows = [row('attempt-1', 100, 'agy'), row('attempt-2', 100, 'agy')];
    const { adapter, ledger } = adapterWith(rows, 0.05);
    await expect(adapter.checkProvider({ provider: 'openai', nowIso: NOW_ISO })).resolves.toEqual({ allowed: true });
    expect(ledger.readCalls).toBe(1);
  });

  it('a malformed ledger response envelope is refused budget-unknown, never allowed', async () => {
    const exhausted = [row('attempt-1', 0.025), row('attempt-2', 0.025)];
    const getterEnvelope = {
      outcome: 'read',
      get rows(): SpendLedgerRow[] {
        return exhausted;
      },
    };
    const holey: SpendLedgerRow[] = [];
    holey.length = 2;
    const envelopes: unknown[] = [
      new Proxy({ outcome: 'read', rows: exhausted }, {}),
      { outcome: 'read', rows: new Proxy(exhausted, {}) },
      getterEnvelope,
      { outcome: 'read' },
      { outcome: 'read', rows: 'not-an-array' },
      { outcome: 'read', rows: holey },
      Object.create({ outcome: 'read', rows: exhausted }),
      null,
      [],
    ];
    for (const envelope of envelopes) {
      const ledger = new LedgerFake(() => envelope as SpendLedgerReadMonthResult);
      const adapter = new SpendBudgetAdapter({
        ledger: ledger as SpendLedgerPort,
        budgets: [{ provider: 'openai', monthlyUsd: 0.05 }],
      });
      await expect(adapter.checkProvider({ provider: 'openai', nowIso: NOW_ISO })).resolves.toEqual({
        allowed: false,
        reason: 'budget-unknown',
      });
    }
  });

  it('an invalid instant is refused budget-unknown even for an uncapped provider', async () => {
    const ledger = new LedgerFake(() => ({ outcome: 'read', rows: [] }));
    const adapter = new SpendBudgetAdapter({
      ledger: ledger as SpendLedgerPort,
      budgets: [{ provider: 'other-provider', monthlyUsd: 5 }],
    });
    await expect(adapter.checkProvider({ provider: 'openai', nowIso: 'invalid' })).resolves.toEqual({
      allowed: false,
      reason: 'budget-unknown',
    });
    expect(ledger.readCalls).toBe(0);
  });
});
