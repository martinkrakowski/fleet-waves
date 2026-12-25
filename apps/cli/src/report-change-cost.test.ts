import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { FleetCliRuntime } from './composition.js';
import { reportCommand } from './report.js';

const NOW = new Date('2026-12-21T00:00:00.000Z');
const RUN = 'run-01MA0XCCZH28NFMX685D62VRM4';
const OTHER_RUN = 'run-01MA0XCCZH28NFMX685D62VRM5';

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'change-cost-'));
});
afterEach(() => {
  rmSync(folder, { recursive: true, force: true });
});

const spend = (attemptId: string, model: string, costUsd: number, seatId = 's') => ({
  attemptId, seatId, model, costUsd, costBasis: 'metered', tokensInput: 2_000_000,
  tokensOutput: 0, tokensReasoning: 0, tokensCacheRead: 0, tokensCacheWrite: 0, recordedAtIso: '2026-12-19T00:00:00.000Z',
});

const LANE_RUN = { runId: RUN, workOrderId: 'wo-1', round: 0, attemptIds: ['a1', 'a2', 'a3', 'a4', 'a5'], prNumber: 5, branchName: `fleet/${RUN}` };

type Ledger = 'unreadable' | readonly ReturnType<typeof spend>[];
const LEDGER: Ledger = [spend('a1', 'p/model-a', 1.5)];

function runtimeWith(ledger: Ledger, laneRuns: readonly (typeof LANE_RUN)[]): { runtime: FleetCliRuntime; months: string[] } {
  const months: string[] = [];
  const runtime = {
    conductor: {
      laneRunRepository: {
        list: async () => laneRuns,
      },
    },
    execution: {
      attemptRepository: {
        listAllAttempts: async () => [
          { id: 'a2', state: 'ended', sessionId: null },
          { id: 'a3', state: 'cancelled', sessionId: null, seatSelection: { seatId: 's' } },
          { id: 'a4', state: 'cancelled', sessionId: 'ses_1', seatSelection: { seatId: 's' } },
          { id: 'a5', state: 'cancelled', sessionId: null, seatSelection: { seatId: 'plan' } },
        ],
      },
      workOrderRepository: {
        listWorkOrdersByProject: async () => [{ id: 'wo-1', laneId: 'lane-cap-1', repository: 'https://github.com/acme/shop.git' }],
      },
      spendLedger: {
        readMonth: async (month: string) => {
          months.push(month);
          return ledger === 'unreadable'
            ? { outcome: 'unreadable', reason: 'store-unreadable' }
            : { outcome: 'read', rows: month === '2026-12' ? ledger : [] };
        },
      },
    },
  } as unknown as FleetCliRuntime;
  return { runtime, months };
}

const change = (number: number, branch: string) => ({
  repository: 'acme/shop', number, branch, tier: 2, startedAtIso: '2026-12-19T00:00:00Z', mergedAtIso: '2026-12-20T12:00:00Z',
  additions: 3, deletions: 1,
});

async function run(argv: string[], ledger: Ledger = LEDGER, laneRuns = [LANE_RUN]) {
  const out: string[] = [];
  const err: string[] = [];
  const { runtime, months } = runtimeWith(ledger, laneRuns);
  const io = { stdout: (text: string) => void out.push(text), stderr: (text: string) => void err.push(text) };
  const code = await reportCommand(['change-cost', ...argv], io, runtime, { now: () => NOW });
  return { code, out: out.join(''), err: err.join(''), months };
}

function inputFile(content: unknown): string {
  const path = join(folder, 'input.json');
  writeFileSync(path, JSON.stringify(content));
  return path;
}

const INPUT = {
  schemaVersion: 1, changes: [change(5, `fleet/${RUN}`), change(6, 'tidy')], usage: [], renamed: [], planSeats: ['plan'], notMeasured: ['Reviews.'],
};

describe('report change-cost', () => {
  it('refuses an input file over the byte limit', async () => {
    const path = join(folder, 'large.json');
    writeFileSync(path, JSON.stringify(INPUT) + ' '.repeat(16 * 1024 * 1024));
    const { code, out, months } = await run(['--input', path]);
    expect(code).toBe(1);
    expect(JSON.parse(out)).toEqual({ outcome: 'refused', reason: 'input-too-large' });
    expect(months).toEqual([]);
  });

  it('prints the rows, the five lines and the table', async () => {
    const { code, out, months } = await run(['--input', inputFile(INPUT)]);
    expect(code).toBe(0);
    const report = JSON.parse(out);
    expect(report).toMatchObject({ outcome: 'completed', period: { startIso: '2026-12-14T00:00:00.000Z', meteredUsd: { usd: 1.5, attemptsWithoutFigure: 3 } } });
    expect(report.rows).toHaveLength(2);
    const lines = (report.markdown as string).split('\n');
    expect(lines.slice(2, 7).every((line) => line.startsWith('- '))).toBe(true);
    expect(lines[7]).toBe('');
    expect(lines).toContain('- Not measured: Reviews.');
    // One change by a lane, with gaps: there is no average, and the total is a lower bound.
    expect(lines[3]).toContain('lane unknown (known for 0 of 1) metered, unknown (known for 0 of 1)');
    expect(lines[4]).toContain('Spent without a merge: nothing of at least $1.50 (3 attempts without a cost) metered; helper tokens unknown');
    expect(lines[6]).toContain('average for a lane change unknown (known for 0 of 1), before unknown (known for 0 of 0);');
    expect(lines).toContain('- Orchestrating sessions, tokens: unknown.');
    expect(lines.find((line) => line.startsWith('| shop #5'))).toContain('| at least $1.50, 3 unknown | at least 2.00 M + 0.00 M, 3 unknown |');
    expect(lines).toContain('- Lane attempts: 5. 1 ended before a model session was opened; 3 ran without a cost on record.');
    const byHand = lines.find((line) => line.startsWith('| shop #6'));
    expect(byHand).toBe('| shop #6 | 2 | hand | 2026-12-20T12:00:00Z | 36.0 | unknown | unknown | +3 -1 | – | – | – | unknown | – |');
    expect(months).toEqual(['2026-11', '2026-12']);
  });

  it('writes the model table with how many changes each average is known for', async () => {
    const other = { ...LANE_RUN, runId: OTHER_RUN, attemptIds: ['b1', 'b2'], prNumber: 6, branchName: `fleet/${OTHER_RUN}` };
    const input = { ...INPUT, changes: [change(5, `fleet/${RUN}`), change(6, `fleet/${OTHER_RUN}`)] };
    // The first change is complete (a3 never started); the second has no figure for b2.
    const ledger = [
      spend('a1', 'p/model-b', 1.5), spend('a2', 'p/model-b', 0.75), spend('a4', 'p/model-a', 1), spend('a5', 'q/model-c', 9, 'plan'),
      spend('b1', 'p/model-b', 7),
    ];
    const { code, out } = await run(['--input', inputFile(input)], ledger, [LANE_RUN, other]);
    expect(code).toBe(0);
    const lines = (JSON.parse(out).markdown as string).split('\n');
    const title = lines.indexOf('Lanes by model:');
    expect(title).toBeGreaterThan(0);
    expect(lines.slice(title + 1)).toEqual([
      '',
      '| Model | Changes | Metered cost per change | Tokens per change |',
      '| --- | --- | --- | --- |',
      '| model-a | 1 | $1.00 (known for 1 of 1) | 2.00 M + 0.00 M (known for 1 of 1) |',
      '| model-b | 2 | $2.25 (known for 1 of 2) | 4.00 M + 0.00 M (known for 1 of 2) |',
      '| model-c | 1 | unknown (known for 0 of 1) | 2.00 M + 0.00 M (known for 1 of 1) |',
      '',
    ]);
  });

  it('leaves the model table out when no model is on record', async () => {
    const { code, out } = await run(['--input', inputFile(INPUT)], []);
    expect(code).toBe(0);
    const report = JSON.parse(out);
    expect(report.period.byModel).toEqual([]);
    expect(report.rows).toHaveLength(2);
    expect(report.markdown).not.toContain('Lanes by model');
    expect(report.markdown).not.toContain('| Model |');
  });

  it('refuses an input or a ledger that it cannot read', async () => {
    expect(await run(['--input', join(folder, 'absent')])).toMatchObject({ code: 1, out: expect.stringContaining('input-unreadable') });
    expect(await run(['--input', inputFile({})])).toMatchObject({ code: 1, out: expect.stringContaining('input-invalid') });
    expect(await run(['--input', inputFile(INPUT)], 'unreadable')).toMatchObject({ code: 1, out: expect.stringContaining('stores-unreadable') });
  });

  it.each([
    [[]],
    [['--input']],
    [['--nope', 'x']],
    [['--input', 'x', '--since', '2026-12-14']],
    [['--input', 'x', '--since', '2026-12-22T00:00:00Z']],
  ])('exits 2 on the options %j', async (argv) => {
    expect((await run(argv)).code).toBe(2);
  });
});
