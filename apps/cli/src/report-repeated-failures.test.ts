import { describe, expect, it } from 'vitest';

import { REPEATED_FAILURE_MAX_RUNS } from '@fleet/work-execution';
import type {
  LaneRunJournalEntryRecord,
  RepeatedFailureRow,
  RepeatedFailureTotals,
  SpendLedgerRow,
} from '@fleet/work-execution';

import type { FleetCliRuntime } from './composition.js';
import { reportCommand } from './report.js';
import { renderRepeatedFailuresMarkdown } from './report-repeated-failures.js';

const NOW = new Date('2026-12-26T00:00:00.000Z');
const RUN_A = 'run-a';
const RUN_B = 'run-b';

interface TestRun {
  readonly runId: string;
  readonly attemptIds: readonly string[];
}

function testRun(runId: string, attemptIds: readonly string[] = []): TestRun {
  return { runId, attemptIds };
}

function failure(runId: string, recordedAtIso: string, reasonCode: string): LaneRunJournalEntryRecord {
  return {
    version: 1,
    entryId: `entry-${runId}-${recordedAtIso}-${reasonCode}`,
    kind: 'result',
    key: null,
    runId,
    recordedAtIso,
    mode: null,
    expectedRevision: null,
    mintedId: null,
    outcome: 'refused',
    reasonCode,
    detail: null,
    grantId: null,
    state: null,
  };
}

function spend(attemptId: string, costUsd: number | null): SpendLedgerRow {
  return {
    attemptId,
    workOrderId: `work-${attemptId}`,
    runId: null,
    seatId: 'seat',
    seatRole: 'first-pass',
    provider: 'provider',
    model: 'provider/model',
    month: '2026-12',
    tokensInput: 100,
    tokensOutput: 10,
    tokensReasoning: 0,
    tokensCacheRead: 0,
    tokensCacheWrite: 0,
    costUsd,
    costBasis: costUsd === null ? 'unknown' : 'metered',
    recordedAtIso: '2026-12-15T00:00:00.000Z',
  };
}

interface RuntimeOptions {
  readonly runs?: readonly TestRun[];
  readonly entries?: ReadonlyMap<string, readonly LaneRunJournalEntryRecord[]>;
  readonly ledgerRows?: readonly SpendLedgerRow[];
  readonly runListThrows?: boolean;
  readonly journalThrows?: boolean;
  readonly ledgerUnreadable?: boolean;
}

interface Counters {
  runReads: number;
  journalReads: number;
  monthReads: number;
}

function runtimeWith(options: RuntimeOptions = {}): {
  readonly runtime: FleetCliRuntime;
  readonly counters: Counters;
  readonly months: string[];
  readonly journalRuns: string[][];
} {
  const counters: Counters = { runReads: 0, journalReads: 0, monthReads: 0 };
  const months: string[] = [];
  const journalRuns: string[][] = [];
  const runtime = {
    conductor: {
      laneRunRepository: {
        list: async () => {
          counters.runReads += 1;
          if (options.runListThrows === true) {
            throw new Error('run store unavailable');
          }
          return options.runs ?? [];
        },
      },
      laneRunJournal: {
        listForRuns: async (runIds: readonly string[]) => {
          counters.journalReads += 1;
          journalRuns.push([...runIds]);
          if (options.journalThrows === true) {
            throw new Error('journal store unavailable');
          }
          return options.entries ?? new Map();
        },
      },
    },
    execution: {
      spendLedger: {
        readMonth: async (month: string) => {
          counters.monthReads += 1;
          months.push(month);
          if (options.ledgerUnreadable === true) {
            return { outcome: 'unreadable', reason: 'store-unreadable' };
          }
          return { outcome: 'read', rows: options.ledgerRows ?? [] };
        },
      },
    },
  } as unknown as FleetCliRuntime;
  return { runtime, counters, months, journalRuns };
}

interface RunResult {
  readonly code: number;
  readonly out: string;
  readonly err: string;
  readonly counters: Counters;
  readonly months: string[];
  readonly journalRuns: string[][];
}

async function run(argv: readonly string[], options: RuntimeOptions = {}): Promise<RunResult> {
  const out: string[] = [];
  const err: string[] = [];
  const { runtime, counters, months, journalRuns } = runtimeWith(options);
  const code = await reportCommand(
    ['repeated-failures', ...argv],
    { stdout: (text) => void out.push(text), stderr: (text) => void err.push(text) },
    runtime,
    { now: () => NOW },
  );
  return { code, out: out.join(''), err: err.join(''), counters, months, journalRuns };
}

describe('report repeated-failures', () => {
  it('prints the ranked rows and the same rows as Markdown', async () => {
    const runs = [testRun(RUN_A, ['attempt-a']), testRun(RUN_B, ['attempt-b', 'attempt-c'])];
    const entries = new Map<string, readonly LaneRunJournalEntryRecord[]>([
      [RUN_A, [
        failure(RUN_A, '2026-12-10T00:00:00.000Z', 'runner-refused'),
        failure(RUN_A, '2026-12-15T00:00:00.000Z', 'runner-refused'),
      ]],
      [RUN_B, [
        failure(RUN_B, '2026-12-16T00:00:00.000Z', 'runner-refused'),
        failure(RUN_B, '2026-12-16T01:00:00.000Z', 'review-unknown'),
      ]],
    ]);
    const result = await run([], {
      runs,
      entries,
      ledgerRows: [spend('attempt-a', 2), spend('attempt-b', 3), spend('attempt-c', null)],
    });

    expect(result.code).toBe(0);
    const document = JSON.parse(result.out);
    expect(document).toMatchObject({
      outcome: 'completed',
      totals: {
        runsSeen: 2,
        runsWithSignature: 2,
        unmergedRunsWithoutSignature: 0,
        unmergedMeteredUsd: 5,
        attemptsWithoutCost: 1,
      },
    });
    expect(document.rows).toEqual([
      {
        signature: 'step:runner-refused',
        area: 'platform',
        runs: 2,
        mergedRuns: 0,
        unmergedMeteredUsd: 5,
        attemptsWithoutCost: 1,
        firstAtIso: '2026-12-15T00:00:00.000Z',
        lastAtIso: '2026-12-16T00:00:00.000Z',
        previousRuns: 1,
      },
      {
        signature: 'step:review-unknown',
        area: 'platform',
        runs: 1,
        mergedRuns: 0,
        unmergedMeteredUsd: 3,
        attemptsWithoutCost: 1,
        firstAtIso: '2026-12-16T01:00:00.000Z',
        lastAtIso: '2026-12-16T01:00:00.000Z',
        previousRuns: 0,
      },
    ]);
    const lines = document.markdown.split('\n');
    const tableRows = lines.filter((line: string) => line.startsWith('| step:'));
    expect(tableRows).toEqual([
      '| step:runner-refused | platform | 2 | 0 | at least $5.00 | 1 | 2026-12-15T00:00:00.000Z | 2026-12-16T00:00:00.000Z | 1 |',
      '| step:review-unknown | platform | 1 | 0 | at least $3.00 | 1 | 2026-12-16T01:00:00.000Z | 2026-12-16T01:00:00.000Z | 0 |',
    ]);
    expect(tableRows).toHaveLength(document.rows.length);
    expect(lines).toContain(
      'Summary: 2 runs seen; 2 runs with a signature; 0 unmerged runs without a signature; metered cost of unmerged runs at least $5.00 (1 attempt without a cost).',
    );
    expect(lines).toContain(
      'Rows overlap when a run has more than one failure signature, so their runs and costs must not be added up.',
    );
  });

  it('escapes a pipe in a Markdown cell', () => {
    const row: RepeatedFailureRow = {
      signature: 'step:runner|refused',
      area: 'platform',
      runs: 1,
      mergedRuns: 0,
      unmergedMeteredUsd: null,
      attemptsWithoutCost: 1,
      firstAtIso: '2026-12-20T00:00:00.000Z',
      lastAtIso: '2026-12-20T00:00:00.000Z',
      previousRuns: 0,
    };
    const totals: RepeatedFailureTotals = {
      runsSeen: 1,
      runsWithSignature: 1,
      unmergedRunsWithoutSignature: 0,
      unmergedMeteredUsd: null,
      attemptsWithoutCost: 1,
    };
    const markdown = renderRepeatedFailuresMarkdown(
      { startIso: '2026-12-12T00:00:00.000Z', endIso: '2026-12-26T00:00:00.000Z' },
      totals,
      [row],
    );
    expect(markdown).toContain('| step:runner\\|refused | platform | 1 | 0 | at least $0.00 | 1 |');
  });

  it('reads the journal for every listed run', async () => {
    const result = await run([], { runs: [testRun(RUN_A), testRun(RUN_B)] });
    expect(result.code).toBe(0);
    expect(result.journalRuns).toEqual([[RUN_A, RUN_B]]);
  });

  it('reads every spend month of both periods', async () => {
    const result = await run([
      '--since', '2026-12-01T00:00:00.000Z',
      '--until', '2027-01-01T00:00:00.000Z',
    ]);
    expect(result.code).toBe(0);
    expect(result.months).toEqual(['2026-09', '2026-10', '2026-11', '2026-12']);
    expect(result.counters).toEqual({ runReads: 1, journalReads: 1, monthReads: 4 });
  });

  it('an unreadable store refuses the report with exit code 1 and prints no rows', async () => {
    const results = await Promise.all([
      run([], { runListThrows: true }),
      run([], { journalThrows: true }),
      run([], { ledgerUnreadable: true }),
    ]);
    for (const result of results) {
      expect(result.code).toBe(1);
      expect(JSON.parse(result.out)).toEqual({ outcome: 'refused', reason: 'stores-unreadable' });
      expect(result.out).not.toContain('"rows"');
    }
  });

  it('a report refusal is printed with its reason and exit code 1', async () => {
    const runs = Array.from(
      { length: REPEATED_FAILURE_MAX_RUNS + 1 },
      (_, index) => testRun(`run-${index}`),
    );
    const result = await run([], { runs });
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out)).toEqual({ outcome: 'refused', reason: 'too-large' });
    expect(result.out).not.toContain('"rows"');
  });

  it('an unknown, repeated or reserved flag is a usage error with exit code 2', async () => {
    const cases: ReadonlyArray<ReadonlyArray<string>> = [
      ['--not-a-flag', 'unknown-value'],
      ['--since', '2026-12-12T00:00:00.000Z', '--since', '2026-12-12T00:00:00.000Z'],
      ['--__proto__', 'reserved-value'],
      ['--constructor', 'reserved-value'],
      ['--prototype', 'reserved-value'],
    ];
    for (const argv of cases) {
      const result = await run(argv);
      expect(result.code).toBe(2);
      expect(result.out).toBe('');
      expect(result.err).not.toContain('unknown-value');
      expect(result.err).not.toContain('reserved-value');
      expect(result.counters).toEqual({ runReads: 0, journalReads: 0, monthReads: 0 });
    }
  });

  it('an overlong or unzoned time is a usage error and is not printed', async () => {
    const overlong = `2026-12-12T00:00:00.${'1'.repeat(50)}Z`;
    const unzoned = '2026-12-12T00:00:00';
    for (const value of [overlong, unzoned]) {
      const result = await run(['--since', value]);
      expect(result.code).toBe(2);
      expect(result.out).toBe('');
      expect(result.err).not.toContain(value);
      expect(result.counters).toEqual({ runReads: 0, journalReads: 0, monthReads: 0 });
    }
  });

  it('a missing cost is shown as at least and never as zero', async () => {
    const runId = 'run-without-cost';
    const result = await run([], {
      runs: [testRun(runId, ['attempt-without-cost'])],
      entries: new Map([[runId, [failure(runId, '2026-12-20T00:00:00.000Z', 'ci-failed')]]]),
    });

    expect(result.code).toBe(0);
    const document = JSON.parse(result.out);
    expect(document.totals).toMatchObject({
      unmergedMeteredUsd: null,
      attemptsWithoutCost: 1,
    });
    expect(result.out).not.toContain('"unmergedMeteredUsd":0');
    expect(document.markdown).toContain('metered cost of unmerged runs at least $0.00 (1 attempt without a cost).');
    expect(document.markdown).toContain('| step:ci-failed | other | 1 | 0 | at least $0.00 | 1 |');
    expect(document.markdown).not.toContain('metered cost of unmerged runs $0.00');
    expect(document.markdown).not.toContain('| $0.00 |');
  });

  it('a missing time value or an inverted period is a usage error', async () => {
    for (const argv of [
      ['--since'],
      ['--since', '2026-12-27T00:00:00.000Z', '--until', '2026-12-26T00:00:00.000Z'],
    ]) {
      const result = await run(argv);
      expect(result.code).toBe(2);
      expect(result.out).toBe('');
      expect(result.err).not.toContain('2026-12-27');
      expect(result.counters).toEqual({ runReads: 0, journalReads: 0, monthReads: 0 });
    }
  });
});
