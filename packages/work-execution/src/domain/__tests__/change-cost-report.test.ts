import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import { buildChangeCostReport, parseChangeCostInput } from '../change-cost-report.js';
import type { ChangeCostInput, ChangeCostRun, MergedChange, OutsideUsage } from '../change-cost-report.js';
import type { SpendLedgerRow } from '../spend-ledger.js';

const REPO = 'acme/shop';
const START = '2026-12-14T00:00:00.000Z';
const END = '2026-12-21T00:00:00.000Z';
const DIGITS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** A run id whose ULID carries the given time. */
function runIdAt(iso: string, tail: string): string {
  let ms = Date.parse(iso);
  let head = '';
  for (let digit = 0; digit < 10; digit += 1) {
    head = DIGITS[ms % 32]! + head;
    ms = Math.floor(ms / 32);
  }
  return `run-${head}${tail.padEnd(16, '0')}`;
}

function change(number: number, branch: string, mergedAtIso: string, extra: Partial<MergedChange> = {}): MergedChange {
  return {
    repository: REPO, number, branch, tier: 1, startedAtIso: mergedAtIso, mergedAtIso, additions: 10, deletions: 2, ...extra,
  };
}

function lane(unit: string, startIso: string, attemptIds: string[], extra: Partial<ChangeCostRun['run']> = {}): ChangeCostRun {
  const runId = runIdAt(startIso, attemptIds[0]!.toUpperCase().replace(/[^0-9A-HJKMNP-TV-Z]/g, ''));
  return {
    run: { runId, workOrderId: `wo-${unit}`, round: 0, attemptIds, prNumber: null, branchName: `fleet/${runId}`, ...extra },
    unit,
    repository: `https://github.com/${REPO}.git`,
  };
}

function spend(attemptId: string, costUsd: number | null, extra: Partial<SpendLedgerRow> = {}): SpendLedgerRow {
  return {
    attemptId, workOrderId: 'wo-1', runId: null, seatId: 'paid-seat', seatRole: 'first-pass', provider: 'p', model: 'p/model-a',
    month: '2026-12', tokensInput: 100, tokensOutput: 10, tokensReasoning: 0, tokensCacheRead: 1000, tokensCacheWrite: 0,
    costUsd, costBasis: costUsd === null ? 'unknown' : 'metered', recordedAtIso: '2026-12-16T00:00:00.000Z', ...extra,
  };
}

function helper(changes: number[], join: OutsideUsage['join'], fresh = 600): OutsideUsage {
  return {
    kind: 'helper', startedAtIso: '2026-12-15T00:00:00.000Z', endedAtIso: '2026-12-15T02:00:00.000Z',
    tokens: { fresh, cached: 6000 }, join, changes: changes.map((number) => ({ repository: REPO, number })),
  };
}

function build(input: Partial<ChangeCostInput>, runs: ChangeCostRun[] = [], rows: SpendLedgerRow[] = [], notStarted: string[] = []) {
  return buildChangeCostReport({
    input: { schemaVersion: 1, changes: [], usage: [], renamed: [], planSeats: [], notMeasured: [], ...input },
    runs, spend: rows, notStarted: new Set(notStarted), startIso: START, endIso: END, generatedAtIso: END,
  });
}

describe('buildChangeCostReport', () => {
  it('counts the failed runs of a unit towards the change of a helper that finished the unit', () => {
    const report = build(
      { changes: [change(7, 'helper/CAP-1', '2026-12-18T00:00:00Z')], usage: [helper([7], 'exact')] },
      [lane('cap-1', '2026-12-14T00:00:00Z', ['a1', 'a2']), lane('cap-1', '2026-12-19T00:00:00Z', ['a3'])],
      [spend('a1', 1), spend('a2', 2), spend('a3', 5)],
    );
    const [row] = report.rows;
    expect(row).toMatchObject({ maker: 'helper', hours: 96, attempts: 3, reviewRounds: null, helperJoin: 'exact' });
    expect(row?.lane).toMatchObject({ runs: 1, attempts: 2, meteredUsd: 3, attemptsWithoutFigure: 0 });
    // The run that started after the merge bought nothing.
    expect(report.period).toMatchObject({
      meteredUsd: { usd: 8, attemptsWithoutFigure: 0 }, meteredUsdWithoutMerge: { usd: 5, attemptsWithoutFigure: 0 },
    });
  });

  it('counts an earlier failed run towards the lane change of the same unit', () => {
    const merged = lane('cap-1', '2026-12-16T00:00:00Z', ['a2', 'a3'], { prNumber: 9, round: 1 });
    const report = build(
      { changes: [change(9, merged.run.branchName!, '2026-12-17T00:00:00Z')] },
      [lane('cap-1', '2026-12-15T00:00:00Z', ['a1']), merged],
      [spend('a1', 1, { model: 'p/model-b' }), spend('a2', 2), spend('a3', 4)],
    );
    expect(report.rows[0]).toMatchObject({ maker: 'lane', models: ['model-a'], attempts: 3, reviewRounds: 2, hours: 48 });
    expect(report.rows[0]?.lane?.meteredUsd).toBe(7);
    expect(report.period.meteredUsdWithoutMerge).toEqual({ usd: null, attemptsWithoutFigure: 0 });
  });

  it('keeps a missing figure missing', () => {
    const merged = lane('u', '2026-12-16T00:00:00Z', ['a1', 'a2'], { prNumber: 9 });
    const report = build(
      { changes: [change(9, merged.run.branchName!, '2026-12-17T00:00:00Z'), change(10, 'tidy', '2026-12-17T00:00:00Z')] },
      [merged],
      [spend('a1', null)],
    );
    expect(report.rows[0]?.lane).toMatchObject({ meteredUsd: null, attemptsWithoutFigure: 2 });
    expect(report.rows[1]).toMatchObject({ maker: 'hand', attempts: null, lane: null, helperTokens: null, helperJoin: 'none' });
    expect(report.period.byMaker.hand).toMatchObject({ changes: 1, changesWithoutFigure: 1, helperTokensPerChange: { average: null, known: 0, of: 1 } });
    expect(report.period).toMatchObject({
      laneAttempts: 2, laneAttemptsWithoutFigure: 2, meteredUsd: { usd: null, attemptsWithoutFigure: 2 },
      helperTokens: null, helperTokensWithoutMerge: null, sessionTokens: null,
    });
  });

  it('averages only over changes whose figure is complete', () => {
    const lanes = ['a', 'b', 'c'].map((unit, index) =>
      lane(unit, '2026-12-16T00:00:00Z', [`${unit}1`, `${unit}2`], { prNumber: index + 1 }));
    const report = build(
      { changes: lanes.map(({ run }, index) => change(index + 1, run.branchName!, '2026-12-17T00:00:00Z')) },
      lanes,
      // The first is complete, the second lacks one attempt, the third lacks a cost and part of a token count.
      [spend('a1', 6), spend('a2', 4), spend('b1', 1), spend('c1', null, { tokensOutput: null }), spend('c2', 1)],
    );
    expect(report.period.byMaker.lane).toMatchObject({
      laneUsdPerChange: { average: 10, known: 1, of: 3 },
      laneTokensPerChange: { average: { fresh: 220, cached: 2000 }, known: 1, of: 3 },
    });
    expect(report.rows.map((row) => row.lane?.attemptsWithoutTokens)).toEqual([0, 1, 1]);
    expect(report.period.meteredUsd).toEqual({ usd: 12, attemptsWithoutFigure: 2 });
  });

  it('names the gaps in the spend that merged nothing', () => {
    const open = lane('open', '2026-12-16T00:00:00Z', ['a1', 'a2']);
    // The run started before the period, but its spend without a cost was booked in it.
    const older = lane('older', '2026-12-13T00:00:00Z', ['b1']);
    expect(build({}, [open, older], [spend('a1', 3), spend('b1', null)]).period).toMatchObject({
      meteredUsdWithoutMerge: { usd: 3, attemptsWithoutFigure: 2 },
    });
  });

  it('tells an attempt that never started from one whose cost is unknown', () => {
    const merged = lane('u', '2026-12-16T00:00:00Z', ['a1', 'a2', 'a3'], { prNumber: 9 });
    const report = build(
      { changes: [change(9, merged.run.branchName!, '2026-12-17T00:00:00Z')] },
      [merged], [spend('a1', 1)], ['a1', 'a2'],
    );
    expect(report.rows[0]?.lane).toMatchObject({ attempts: 3, attemptsNotStarted: 1, attemptsWithoutFigure: 1, meteredUsd: 1 });
    expect(report.period).toMatchObject({ laneAttemptsNotStarted: 1, laneAttemptsWithoutFigure: 1 });
  });

  it('keeps the price of a plan seat out of the metered column', () => {
    const merged = lane('u', '2026-12-16T00:00:00Z', ['a1', 'a2'], { prNumber: 9 });
    const report = build(
      { changes: [change(9, merged.run.branchName!, '2026-12-17T00:00:00Z')], planSeats: ['plan-seat'] },
      [merged],
      [spend('a1', 1), spend('a2', 50, { seatId: 'plan-seat' })],
    );
    expect(report.rows[0]?.lane).toMatchObject({
      meteredUsd: 1, attemptsWithoutFigure: 0, tokens: { fresh: 110, cached: 1000 }, planTokens: { fresh: 110, cached: 1000 },
    });
    expect(report.period.meteredUsd).toEqual({ usd: 1, attemptsWithoutFigure: 0 });
  });

  it('averages each model\'s metered cost over the merged changes it worked on', () => {
    const lanes = [['a1', 'a2', 'a3'], ['b1'], ['c1']].map((attemptIds, index) =>
      lane(`unit-${index}`, '2026-12-16T00:00:00Z', attemptIds, { prNumber: index + 1 }));
    const report = build(
      {
        changes: [
          ...lanes.slice(0, 2).map(({ run }, index) => change(index + 1, run.branchName!, '2026-12-17T00:00:00Z')),
          change(3, lanes[2]!.run.branchName!, '2026-12-12T00:00:00Z'),
        ],
      },
      lanes,
      [spend('a1', 2, { model: 'p/q/model-b' }), spend('a2', 3), spend('a3', 4), spend('b1', 1), spend('c1', 40)],
    );
    expect(report.period.byModel).toEqual([
      {
        model: 'model-a', changes: 2, usdPerChange: { average: 4, known: 2, of: 2 },
        tokensPerChange: { average: { fresh: 165, cached: 1500 }, known: 2, of: 2 },
      },
      {
        model: 'model-b', changes: 1, usdPerChange: { average: 2, known: 1, of: 1 },
        tokensPerChange: { average: { fresh: 110, cached: 1000 }, known: 1, of: 1 },
      },
    ]);
    // A change of the period before is counted there and nowhere else.
    expect(report.before.byModel).toMatchObject([{ model: 'model-a', changes: 1, usdPerChange: { average: 40, known: 1, of: 1 } }]);
  });

  it('counts the failed runs of a unit towards the model that ran them', () => {
    const report = build(
      { changes: [change(7, 'helper/CAP-1', '2026-12-18T00:00:00Z')], usage: [helper([7], 'exact')] },
      [lane('cap-1', '2026-12-14T00:00:00Z', ['a1', 'a2']), lane('cap-1', '2026-12-19T00:00:00Z', ['a3'])],
      [spend('a1', 1), spend('a2', 2), spend('a3', 5, { model: 'p/model-late' })],
    );
    expect(report.rows[0]).toMatchObject({ maker: 'helper', models: [] });
    // The run that started after the merge belongs to no change, so its model has no entry.
    expect(report.period.byModel).toMatchObject([{ model: 'model-a', changes: 1, usdPerChange: { average: 3, known: 1, of: 1 } }]);
    expect(report.period.byModel).toHaveLength(1);
  });

  it('leaves a change with a missing figure out of the per-model average', () => {
    const lanes = ['a', 'b', 'c'].map((unit, index) =>
      lane(unit, '2026-12-16T00:00:00Z', [`${unit}1`, `${unit}2`], { prNumber: index + 1 }));
    const report = build(
      { changes: lanes.map(({ run }, index) => change(index + 1, run.branchName!, '2026-12-17T00:00:00Z')) },
      lanes,
      // The first is complete, the second lacks a row, the third lacks the cost and part of the token count of another model.
      [
        spend('a1', 6), spend('a2', 4), spend('b1', 1),
        spend('c1', 1), spend('c2', null, { model: 'p/model-b', tokensOutput: null }),
      ],
    );
    expect(report.period.byModel).toEqual([
      {
        model: 'model-a', changes: 3, usdPerChange: { average: 10, known: 1, of: 3 },
        tokensPerChange: { average: { fresh: 220, cached: 2000 }, known: 1, of: 3 },
      },
      {
        model: 'model-b', changes: 1, usdPerChange: { average: null, known: 0, of: 1 },
        tokensPerChange: { average: null, known: 0, of: 1 },
      },
    ]);
  });

  it('shows no metered average for a model on a plan seat', () => {
    const merged = lane('u', '2026-12-16T00:00:00Z', ['a1', 'a2', 'a3'], { prNumber: 9 });
    const report = build(
      { changes: [change(9, merged.run.branchName!, '2026-12-17T00:00:00Z')], planSeats: ['plan-seat', 'free-seat'] },
      [merged],
      [
        spend('a1', 1), spend('a2', 50, { seatId: 'plan-seat', model: 'p/model-plan' }),
        spend('a3', 0, { seatId: 'free-seat', model: 'p/model-free' }),
      ],
    );
    const tokensPerChange = { average: { fresh: 110, cached: 1000 }, known: 1, of: 1 };
    expect(report.period.byModel).toEqual([
      { model: 'model-a', changes: 1, usdPerChange: { average: 1, known: 1, of: 1 }, tokensPerChange },
      { model: 'model-free', changes: 1, usdPerChange: { average: null, known: 0, of: 1 }, tokensPerChange },
      { model: 'model-plan', changes: 1, usdPerChange: { average: null, known: 0, of: 1 }, tokensPerChange },
    ]);
  });

  it('splits a helper over its changes and puts the others outside the table', () => {
    const report = build({
      changes: [change(1, 'helper/a', '2026-12-16T00:00:00Z'), change(2, 'b', '2026-12-16T00:00:00Z')],
      usage: [helper([1, 2], 'exact'), helper([2], 'weak'), helper([], 'none', 50), helper([99], 'exact', 70),
        { ...helper([], 'none', 9), kind: 'session' }],
    });
    expect(report.period.byMaker.helper).toMatchObject({
      changes: 2, helperTokensPerChange: { average: { fresh: 600, cached: 6000 }, known: 2, of: 2 },
    });
    expect(report.rows.map((row) => [row.maker, row.helperTokens?.fresh])).toEqual([['helper', 300], ['helper', 900]]);
    expect(report.period).toMatchObject({
      helpers: 4, helpersWithoutMerge: 2, helperTokens: { fresh: 1320 }, helperTokensWithoutMerge: { fresh: 120 },
      sessionTokens: { fresh: 9 },
    });
  });

  it('does not count a train batch as a change and compares with the period before', () => {
    const report = build({
      changes: [change(1, 'train/b1', '2026-12-16T00:00:00Z'), change(2, 'x', '2026-12-16T00:00:00Z'), change(3, 'y', '2026-12-10T00:00:00Z')],
    });
    expect(report.rows).toHaveLength(2);
    expect(report.period.trainBatches).toBe(1);
    expect(report.period.byMaker.hand.changes).toBe(1);
    expect(report.before.byMaker.hand.changes).toBe(1);
    expect(report.before.startIso).toBe('2026-12-07T00:00:00.000Z');
  });

  it('follows a repository to its new name', () => {
    const run = { ...lane('cap-1', '2026-12-14T00:00:00Z', ['a1']), repository: 'git@github.com:acme/old-shop.git' };
    const input = { changes: [change(7, 'rescue/cap-1', '2026-12-18T00:00:00Z')] };
    expect(build(input, [run]).rows[0]?.lane).toBeNull();
    expect(build({ ...input, renamed: [{ from: 'acme/old-shop', to: REPO }] }, [run]).rows[0]?.lane?.runs).toBe(1);
  });
});

describe('parseChangeCostInput', () => {
  const valid = {
    schemaVersion: 1, changes: [change(1, 'helper/a', END)], usage: [helper([1], 'exact')],
    renamed: [], planSeats: ['s'], notMeasured: ['Reviews.'],
  };

  it('reads a valid input', () => {
    expect(parseChangeCostInput(valid, types.isProxy)).toEqual(valid);
  });

  it.each([
    ['another version', { ...valid, schemaVersion: 2 }],
    ['an unknown field', { ...valid, extra: 1 }],
    ['a change listed twice', { ...valid, changes: [valid.changes[0], valid.changes[0]] }],
    ['a negative count', { ...valid, changes: [{ ...valid.changes[0], additions: -1 }] }],
    ['a time without a zone', { ...valid, changes: [{ ...valid.changes[0], mergedAtIso: '2026-12-14T00:00:00' }] }],
    ['a branch that breaks the table', { ...valid, changes: [{ ...valid.changes[0], branch: 'a|b' }] }],
    ['a join without a change', { ...valid, usage: [{ ...valid.usage[0], changes: [] }] }],
    ['a note with a line break', { ...valid, notMeasured: ['a\nb'] }],
    ['no object at all', null],
  ])('refuses %s', (_name, input) => {
    expect(parseChangeCostInput(input, types.isProxy)).toBeNull();
  });
});
