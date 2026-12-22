import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { FleetCliRuntime } from './composition.js';
import { reportCommand } from './report.js';

const NOW = new Date('2026-12-21T00:00:00.000Z');
const RUN = 'run-01MA0XCCZH28NFMX685D62VRM4';

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'change-cost-'));
});
afterEach(() => {
  rmSync(folder, { recursive: true, force: true });
});

function runtimeWith(ledger: 'read' | 'unreadable'): { runtime: FleetCliRuntime; months: string[] } {
  const months: string[] = [];
  const runtime = {
    conductor: {
      laneRunRepository: {
        list: async () => [{ runId: RUN, workOrderId: 'wo-1', round: 0, attemptIds: ['a1', 'a2', 'a3', 'a4', 'a5'], prNumber: 5, branchName: `fleet/${RUN}` }],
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
            : {
                outcome: 'read',
                rows: month !== '2026-12' ? [] : [{
                  attemptId: 'a1', seatId: 's', model: 'p/model-a', costUsd: 1.5, costBasis: 'metered', tokensInput: 2_000_000,
                  tokensOutput: 0, tokensReasoning: 0, tokensCacheRead: 0, tokensCacheWrite: 0, recordedAtIso: '2026-12-19T00:00:00.000Z',
                }],
              };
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

async function run(argv: string[], ledger: 'read' | 'unreadable' = 'read') {
  const out: string[] = [];
  const err: string[] = [];
  const { runtime, months } = runtimeWith(ledger);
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
