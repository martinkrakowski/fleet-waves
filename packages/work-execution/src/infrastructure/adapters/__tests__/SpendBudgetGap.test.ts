import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { types } from 'node:util';

import { afterEach, describe, expect, it } from 'vitest';

import { buildSpendLedgerRow, type SpendLedgerRow } from '../../../domain/spend-ledger.js';
import type { SpendLedgerPort, SpendLedgerReadMonthResult } from '../../../application/ports/out/SpendLedgerPort.out-port.js';
import type { AttemptRecord } from '../../../domain/execution-records.js';
import { SpendBudgetAdapter } from '../SpendBudgetAdapter.adapter.js';
import { SpendLedgerFileAdapter } from '../SpendLedgerFileAdapter.adapter.js';

const NOW_ISO = '2026-11-16T09:05:00.000Z';
const MONTH = '2026-11';
const INPUT = { provider: 'openai', nowIso: NOW_ISO };
const ALLOWED = { allowed: true };
const UNKNOWN = { allowed: false, reason: 'budget-unknown' };
const EXHAUSTED = { allowed: false, reason: 'budget-exhausted' };

function attempt(id: string, costUsd: number): AttemptRecord {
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
    runner: { kind: 'opencode', remotePort: null, host: null, hostName: null, agent: null, model: null, variant: null },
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

function row(id = 'attempt-1', costUsd = 0.01): SpendLedgerRow {
  const built = buildSpendLedgerRow({ attempt: attempt(id, costUsd), nowIso: NOW_ISO, isProxy: types.isProxy });
  if (built === null) {
    throw new Error('test row must build');
  }
  return built;
}

/** A ledger that records each call; `gap` answers the gap question. */
class GapLedger implements SpendLedgerPort {
  readonly calls: string[] = [];
  readonly asked: (readonly string[])[] = [];
  rows: SpendLedgerRow[] = [row()];
  gap: () => unknown = () => false;
  read: (call: number) => SpendLedgerReadMonthResult = () => ({ outcome: 'read', rows: [...this.rows] });
  private reads = 0;

  async append(): Promise<never> {
    throw new Error('not used in this test');
  }

  async readMonth(month: string): Promise<SpendLedgerReadMonthResult> {
    this.calls.push(`readMonth ${month}`);
    this.reads += 1;
    return this.read(this.reads);
  }

  async hasGap(month: string, settledAttemptIds: readonly string[]): Promise<boolean> {
    this.calls.push(`hasGap ${month}`);
    this.asked.push([...settledAttemptIds]);
    return this.gap() as boolean;
  }
}

function budgetOver(ledger: SpendLedgerPort, monthlyUsd = 0.05): SpendBudgetAdapter {
  return new SpendBudgetAdapter({ ledger, budgets: [{ provider: 'openai', monthlyUsd }] });
}

const stateDirs: string[] = [];

afterEach(async () => {
  await Promise.all(stateDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('SpendBudgetAdapter gap question', () => {
  it('an open spend-ledger gap refuses budget-unknown', async () => {
    const ledger = new GapLedger();
    await expect(budgetOver(ledger).checkProvider(INPUT)).resolves.toEqual(ALLOWED);
    ledger.gap = () => true;
    await expect(budgetOver(ledger).checkProvider(INPUT)).resolves.toEqual(UNKNOWN);
  });

  it('a failing or non-boolean gap answer refuses budget-unknown', async () => {
    const answers: (() => unknown)[] = [
      () => {
        throw new Error('gap boom');
      },
      () => Promise.reject(new Error('gap rejected')),
      () => undefined,
      () => null,
      () => 0,
      () => 'false',
    ];
    for (const gap of answers) {
      const ledger = new GapLedger();
      ledger.gap = gap;
      await expect(budgetOver(ledger).checkProvider(INPUT)).resolves.toEqual(UNKNOWN);
    }

    const synchronous = new GapLedger();
    synchronous.hasGap = () => {
      throw new Error('gap threw before a promise');
    };
    await expect(budgetOver(synchronous).checkProvider(INPUT)).resolves.toEqual(UNKNOWN);

    const getter = new GapLedger();
    Object.defineProperty(getter, 'hasGap', {
      get: () => {
        throw new Error('gap getter');
      },
    });
    await expect(budgetOver(getter).checkProvider(INPUT)).resolves.toEqual(UNKNOWN);
    await expect(budgetOver(new GapLedger()).checkProvider(INPUT)).resolves.toEqual(ALLOWED);
  });

  it('the gap is asked after the read with the ids that were read', async () => {
    const ledger = new GapLedger();
    const numbered = { ...row('attempt-3'), attemptId: 7 } as unknown as SpendLedgerRow;
    ledger.rows = [row('attempt-1'), row('attempt-2'), numbered];
    await budgetOver(ledger).checkProvider(INPUT);
    expect(ledger.calls).toEqual([`readMonth ${MONTH}`, `hasGap ${MONTH}`, `readMonth ${MONTH}`]);
    expect(ledger.asked).toEqual([['attempt-1', 'attempt-2']]);
  });

  it('a provider with no configured budget does not ask for a gap', async () => {
    const ledger = new GapLedger();
    const adapter = budgetOver(ledger);
    await expect(adapter.checkProvider({ provider: 'other-provider', nowIso: NOW_ISO })).resolves.toEqual(ALLOWED);
    expect(ledger.calls).toEqual([]);
    await adapter.checkProvider(INPUT);
    expect(ledger.asked).toHaveLength(1);
  });

  it('a ledger without a gap answer is decided from its rows', async () => {
    const ledger = new GapLedger();
    Object.defineProperty(ledger, 'hasGap', { value: undefined });
    await expect(budgetOver(ledger).checkProvider(INPUT)).resolves.toEqual(ALLOWED);
    expect(ledger.calls).toEqual([`readMonth ${MONTH}`]);
    await expect(budgetOver(ledger, 0.01).checkProvider(INPUT)).resolves.toEqual(EXHAUSTED);
  });

  it('a dropped row blocks its month until it is stored', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'spend-budget-gap-'));
    stateDirs.push(stateDir);
    const lock = join(stateDir, 'telemetry', `spend-ledger-${MONTH}.jsonl.lock`);
    await mkdir(join(stateDir, 'telemetry'), { recursive: true });
    await writeFile(lock, 'held-by-someone-else', 'utf8');
    const ledger = new SpendLedgerFileAdapter({ stateDir, lockTimeoutMs: 50 });
    const adapter = budgetOver(ledger);

    expect(await ledger.append(row())).toEqual({ outcome: 'refused', reason: 'lock-timeout' });
    await expect(adapter.checkProvider(INPUT)).resolves.toEqual(UNKNOWN);

    await rm(lock);
    expect(await ledger.append(row())).toEqual({ outcome: 'appended' });
    await expect(adapter.checkProvider(INPUT)).resolves.toEqual(ALLOWED);
  });

  it('a row stored during the gap question counts in the decision', async () => {
    const ledger = new GapLedger();
    ledger.gap = () => {
      ledger.rows.push(row('attempt-2', 0.04));
      return false;
    };
    await expect(budgetOver(ledger).checkProvider(INPUT)).resolves.toEqual(EXHAUSTED);
  });

  it('an unreadable second read refuses budget-unknown', async () => {
    const failures: (() => SpendLedgerReadMonthResult)[] = [
      () => ({ outcome: 'unreadable', reason: 'store-unreadable' }),
      () => {
        throw new Error('second read boom');
      },
    ];
    for (const fail of failures) {
      const ledger = new GapLedger();
      ledger.read = (call) => (call === 1 ? { outcome: 'read', rows: [row()] } : fail());
      await expect(budgetOver(ledger).checkProvider(INPUT)).resolves.toEqual(UNKNOWN);
      expect(ledger.calls).toHaveLength(3);
    }
  });
});
