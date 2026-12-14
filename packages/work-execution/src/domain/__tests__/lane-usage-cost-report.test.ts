import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import {
  LANE_USAGE_COST_REPORT_OMISSIONS,
  LANE_USAGE_COST_REPORT_SCHEMA_VERSION,
  buildLaneUsageCostReport,
  type LaneUsageCostReportInput,
  type LaneUsageCostReportRunMeta,
} from '../lane-usage-cost-report.js';
import { LANE_USAGE_LOG_MAX_ROWS, type LaneUsageLogRow } from '../lane-usage-log.js';
import { summariseLaneUsage } from '../lane-usage-summary.js';

const isProxy = (value: unknown): boolean => types.isProxy(value);

function makeRow(overrides: Partial<LaneUsageLogRow> = {}): LaneUsageLogRow {
  return {
    schemaVersion: 1,
    attemptId: 'a1',
    workOrderId: 'wo1',
    runId: 'r1',
    worktreeName: null,
    kind: 'initial',
    fixNumber: 0,
    outcome: null,
    stopReason: null,
    runnerKind: 'opencode',
    billing: 'metered',
    seatRole: 'first-pass',
    model: 'model-a',
    agent: 'agent-a',
    source: 'opencode-db',
    steps: 1,
    wallSeconds: 60,
    runnerMinutes: 1,
    tokensInput: 10,
    tokensOutput: 5,
    tokensReasoning: 0,
    tokensCacheRead: 0,
    tokensCacheWrite: 0,
    costUsd: 2,
    costBasis: 'metered',
    recordedAtIso: '2026-10-15T10:00:00.000Z',
    reason: null,
    ...overrides,
  };
}

function makeInput(overrides: Partial<LaneUsageCostReportInput> = {}): LaneUsageCostReportInput {
  return {
    rows: [makeRow()],
    windowStartIso: '2026-10-15T00:00:00.000Z',
    windowEndIso: '2026-10-16T00:00:00.000Z',
    generatedAtIso: '2026-10-16T00:00:00.000Z',
    infraUsdPerHourEstimate: null,
    infraRateSource: null,
    infraUsdMeasured: null,
    infraMinutes: null,
    ...overrides,
  };
}

function makeMeta(overrides: Partial<LaneUsageCostReportRunMeta> = {}): LaneUsageCostReportRunMeta {
  return { runId: 'r1', tier: 1, finalState: 'merged', fixRounds: 0, parkCount: 0, ...overrides };
}

function okOrThrow(input: unknown) {
  const result = buildLaneUsageCostReport(input, isProxy);
  if (!result.ok) {
    throw new Error(`unexpected refusal: ${result.reason}`);
  }
  return result.report;
}

describe('buildLaneUsageCostReport', () => {
  it('builds a window-filtered lane usage cost report reusing summariseLaneUsage and runnerMinutes', () => {
    const inWindowA = makeRow({ attemptId: 'a1', runnerMinutes: 1, costUsd: 2 });
    const inWindowB = makeRow({ attemptId: 'a2', runnerMinutes: 2, costUsd: 3, wallSeconds: 120 });
    const outOfWindow = makeRow({
      attemptId: 'a3', runId: 'r2', runnerMinutes: 100, costUsd: 500,
      recordedAtIso: '2026-10-14T10:00:00.000Z',
    });
    const unmeasured = makeRow({
      attemptId: 'a4', runnerMinutes: null, wallSeconds: null, costUsd: null,
      costBasis: 'unknown', source: 'unavailable', billing: 'unknown', tokensInput: null,
      tokensOutput: null, tokensReasoning: null, tokensCacheRead: null, tokensCacheWrite: null,
      steps: null,
    });
    const rows = [inWindowA, inWindowB, outOfWindow, unmeasured];
    const expected = summariseLaneUsage([inWindowA, inWindowB, unmeasured]);
    expect(expected.ok).toBe(true);

    const report = okOrThrow(makeInput({ rows, runMeta: [makeMeta()] }));

    expect(report.schemaVersion).toBe(LANE_USAGE_COST_REPORT_SCHEMA_VERSION);
    expect(report.windowStartIso).toBe('2026-10-15T00:00:00.000Z');
    expect(report.windowEndIso).toBe('2026-10-16T00:00:00.000Z');
    expect(report.generatedAtIso).toBe('2026-10-16T00:00:00.000Z');
    expect(report.rowsTotal).toBe(4);
    expect(report.rowsOutOfWindow).toBe(1);
    expect(report.rowsUnmeasured).toBe(1);
    expect(report.lanes).toHaveLength(1);
    if (!expected.ok) {
      return;
    }
    expect(report.lanes[0]!.runnerMinutes).toBe(expected.lanes[0]!.runnerMinutes);
    expect(report.lanes[0]!.runnerMinutes).toBe(3);
    expect(report.lanes[0]!.wallSeconds).toBe(180);
    expect(report.lanes[0]!.unmeasuredAttempts).toBe(1);
    expect(report.lanes[0]!.attemptCount).toBe(3);
    expect(report.lanes[0]!.cost).toEqual(expected.lanes[0]!.cost);
    expect(report.totals.laneCount).toBe(1);
    expect(report.totals.runnerMinutes).toBe(3);
    expect(report.totals.meteredUsd).toBe(5);
    expect(report.totals.wallSeconds).toBe(180);
  });

  it('computes infraUsdEstimate, infraDeltaUsd, infraRatio, and utilisation against measured infra values', () => {
    const rows = [
      makeRow({ attemptId: 'a1', runnerMinutes: 1, costUsd: 2 }),
      makeRow({ attemptId: 'a2', runnerMinutes: 2, costUsd: 3 }),
    ];
    const report = okOrThrow(makeInput({
      rows,
      infraUsdPerHourEstimate: 60,
      infraRateSource: 'declared-rate',
      infraUsdMeasured: 180,
      infraMinutes: 180,
    }));

    // (3 runner minutes / 60) * 60 USD/hour = 3 USD estimated.
    expect(report.lanes[0]!.infraUsdEstimate).toBe(3);
    expect(report.lanes[0]!.laneCostUsd).toBe(8);
    expect(report.totals.infraUsdEstimate).toBe(3);
    expect(report.infraUsdPerHourEstimate).toBe(60);
    expect(report.infraRateSource).toBe('declared-rate');
    expect(report.infraUsdMeasured).toBe(180);
    expect(report.infraMinutes).toBe(180);
    expect(report.totals.infraDeltaUsd).toBe(177);
    expect(report.totals.infraRatio).toBe(60);
    expect(report.utilisation).toBeCloseTo(3 / 180, 12);
  });

  it('keeps null distinct from zero for unmeasured usage, missing rate, missing bill, and zero-minute host time', () => {
    const unmeasured = okOrThrow(makeInput({
      rows: [makeRow({
        runnerMinutes: null, wallSeconds: null, costUsd: null, costBasis: 'unknown',
        source: 'unavailable', billing: 'unknown', steps: null, tokensInput: null,
        tokensOutput: null, tokensReasoning: null, tokensCacheRead: null, tokensCacheWrite: null,
      })],
    }));
    expect(unmeasured.lanes[0]!.runnerMinutes).toBeNull();
    expect(unmeasured.lanes[0]!.infraUsdEstimate).toBeNull();
    expect(unmeasured.lanes[0]!.laneCostUsd).toBeNull();
    expect(unmeasured.totals.runnerMinutes).toBeNull();
    expect(unmeasured.totals.infraUsdEstimate).toBeNull();
    expect(unmeasured.totals.infraUsdMeasured).toBeNull();
    expect(unmeasured.totals.infraDeltaUsd).toBeNull();
    expect(unmeasured.totals.infraRatio).toBeNull();
    expect(unmeasured.utilisation).toBeNull();
    expect(unmeasured.mergedLanes.medianCostUsd).toBeNull();
    expect(unmeasured.mergedLanes.p95CostUsd).toBeNull();
    expect(unmeasured.mergedLanes.fullyLoadedCostPerMergedLaneUsd).toBeNull();

    const freeMetered = okOrThrow(makeInput({
      rows: [makeRow({ costUsd: 0, costBasis: 'metered' })],
    }));
    expect(freeMetered.totals.meteredUsd).toBe(0);
    expect(freeMetered.lanes[0]!.laneCostUsd).toBe(0);

    const missingRate = okOrThrow(makeInput({ infraUsdMeasured: 7, infraMinutes: 0 }));
    expect(missingRate.lanes[0]!.infraUsdEstimate).toBeNull();
    expect(missingRate.lanes[0]!.laneCostUsd).toBe(2);
    expect(missingRate.totals.infraDeltaUsd).toBeNull();
    expect(missingRate.totals.infraRatio).toBeNull();
    expect(missingRate.utilisation).toBeNull();

    const zeroMinuteHost = okOrThrow(makeInput({ infraUsdPerHourEstimate: 60, infraMinutes: 0 }));
    expect(zeroMinuteHost.utilisation).toBeNull();
    expect(zeroMinuteHost.totals.infraUsdEstimate).toBe(1);
  });

  it('keeps the infrastructure estimate null when a lane mixes measured and unmeasured attempts', () => {
    const rows = [
      makeRow({ attemptId: 'a1', runnerMinutes: 5, costUsd: 2 }),
      makeRow({
        attemptId: 'a2', runnerMinutes: null, wallSeconds: null, costUsd: null,
        costBasis: 'unknown', source: 'unavailable', billing: 'unknown', steps: null,
        tokensInput: null, tokensOutput: null, tokensReasoning: null,
        tokensCacheRead: null, tokensCacheWrite: null,
      }),
    ];
    const report = okOrThrow(makeInput({
      rows,
      infraUsdPerHourEstimate: 60,
      infraRateSource: 'declared-rate',
      infraUsdMeasured: 100,
      infraMinutes: 10,
    }));

    // The lane's 5 measured minutes are partial: pricing them would present
    // $5 as the lane's infrastructure cost, so the estimate is unknown.
    expect(report.lanes[0]!.runnerMinutes).toBe(5);
    expect(report.lanes[0]!.unmeasuredAttempts).toBe(1);
    expect(report.lanes[0]!.infraUsdEstimate).toBeNull();
    expect(report.lanes[0]!.laneCostUsd).toBeNull();
    expect(report.totals.infraUsdEstimate).toBeNull();
    expect(report.totals.infraDeltaUsd).toBeNull();
    expect(report.totals.infraRatio).toBeNull();
    // The measured minutes still count as observed usage, so utilisation of
    // the known minutes against host time stays a real number.
    expect(report.utilisation).toBeCloseTo(5 / 10, 12);

    const fullLane = okOrThrow(makeInput({
      rows: [makeRow({ attemptId: 'a1', runnerMinutes: 5, costUsd: 2 })],
      infraUsdPerHourEstimate: 60,
      infraRateSource: 'declared-rate',
      infraUsdMeasured: 100,
      infraMinutes: 10,
    }));
    expect(fullLane.lanes[0]!.infraUsdEstimate).toBe(5);
    expect(fullLane.totals.infraUsdEstimate).toBe(5);
  });

  it('computes merged-lane median and p95 ignoring stopped lanes, and includes stopped lanes in fullyLoadedCostPerMergedLaneUsd', () => {
    const rows = [
      makeRow({ attemptId: 'a1', runId: 'r1', costUsd: 10 }),
      makeRow({ attemptId: 'a2', runId: 'r2', costUsd: 20 }),
      makeRow({ attemptId: 'a3', runId: 'r3', costUsd: 30 }),
      makeRow({ attemptId: 'a4', runId: 'r4', costUsd: 100 }),
    ];
    const runMeta = [
      makeMeta({ runId: 'r1' }),
      makeMeta({ runId: 'r2' }),
      makeMeta({ runId: 'r3' }),
      makeMeta({ runId: 'r4', finalState: 'stopped' }),
    ];
    const report = okOrThrow(makeInput({ rows, runMeta }));

    expect(report.totals.mergedLaneCount).toBe(3);
    expect(report.totals.stoppedLaneCount).toBe(1);
    expect(report.mergedLanes.mergedLaneCount).toBe(3);
    expect(report.mergedLanes.measuredCostLaneCount).toBe(3);
    expect(report.mergedLanes.medianCostUsd).toBe(20);
    // ceil(0.95 * 3) = 3, so the p95 is 30; a stopped lane with 100 must not enter it.
    expect(report.mergedLanes.p95CostUsd).toBe(30);
    // The stopped lane's 100 is still part of the all-lane cost sum: (10 + 20 + 30 + 100) / 3.
    expect(report.mergedLanes.fullyLoadedCostPerMergedLaneUsd).toBeCloseTo(160 / 3, 12);
  });

  it('preserves null when a known/null laneCostUsd mix would understate the fully loaded total', () => {
    const rows = [
      makeRow({ attemptId: 'a1', runId: 'r1', costUsd: 10 }),
      makeRow({ attemptId: 'a2', runId: 'r2', costUsd: 20 }),
      makeRow({ attemptId: 'a3', runId: 'r3', costUsd: 30 }),
      makeRow({
        attemptId: 'a4', runId: 'r4', costUsd: null, costBasis: 'unknown', billing: 'unknown',
        source: 'unavailable', runnerMinutes: null, wallSeconds: null, steps: null,
        tokensInput: null, tokensOutput: null, tokensReasoning: null,
        tokensCacheRead: null, tokensCacheWrite: null,
      }),
    ];
    const runMeta = [
      makeMeta({ runId: 'r1' }),
      makeMeta({ runId: 'r2' }),
      makeMeta({ runId: 'r3' }),
      makeMeta({ runId: 'r4', finalState: 'stopped' }),
    ];
    const report = okOrThrow(makeInput({ rows, runMeta }));

    expect(report.lanes.filter((lane) => lane.laneCostUsd === null)).toHaveLength(1);
    expect(report.mergedLanes.mergedLaneCount).toBe(3);
    expect(report.mergedLanes.measuredCostLaneCount).toBe(3);
    expect(report.mergedLanes.medianCostUsd).toBe(20);
    expect(report.mergedLanes.p95CostUsd).toBe(30);
    // One in-window lane has an unknown cost, so the total is unknown — never 20 (= 60 / 3).
    expect(report.mergedLanes.fullyLoadedCostPerMergedLaneUsd).toBeNull();
  });

  it('leaves laneCostUsd null for a lane mixing a known metered cost with an unknown-cost attempt', () => {
    const rows = [
      makeRow({ attemptId: 'a1', runId: 'r1', costUsd: 2 }),
      makeRow({
        attemptId: 'a2', runId: 'r1', costUsd: null, costBasis: 'unknown', billing: 'unknown',
        source: 'unavailable', runnerMinutes: 1, wallSeconds: null, steps: null,
        tokensInput: null, tokensOutput: null, tokensReasoning: null,
        tokensCacheRead: null, tokensCacheWrite: null,
      }),
      makeRow({ attemptId: 'a3', runId: 'r2', costUsd: 4 }),
    ];
    const runMeta = [makeMeta({ runId: 'r1' }), makeMeta({ runId: 'r2' })];
    const report = okOrThrow(makeInput({ rows, runMeta }));

    const mixed = report.lanes.find((lane) => lane.runId === 'r1');
    expect(mixed!.cost.meteredUsd).toBe(2);
    expect(mixed!.laneCostUsd).toBeNull();
    expect(report.lanes.find((lane) => lane.runId === 'r2')!.laneCostUsd).toBe(4);
    expect(report.mergedLanes.mergedLaneCount).toBe(2);
    expect(report.mergedLanes.measuredCostLaneCount).toBe(1);
    expect(report.mergedLanes.medianCostUsd).toBe(4);
    expect(report.mergedLanes.p95CostUsd).toBe(4);
    expect(report.mergedLanes.fullyLoadedCostPerMergedLaneUsd).toBeNull();
  });

  it('separates plan-quota seats from metered spend and records omissions', () => {
    const rows = [
      makeRow({ attemptId: 'a1', billing: 'metered', costUsd: 2, costBasis: 'metered', model: 'model-a' }),
      makeRow({ attemptId: 'a2', billing: 'plan', costUsd: 4, costBasis: 'plan-estimate', model: 'model-b' }),
      makeRow({
        attemptId: 'a3', billing: 'unknown', costUsd: null, costBasis: 'unknown',
        model: 'model-b', runnerMinutes: null, source: 'unavailable', wallSeconds: null,
        steps: null, tokensInput: null, tokensOutput: null, tokensReasoning: null,
        tokensCacheRead: null, tokensCacheWrite: null,
      }),
    ];
    const report = okOrThrow(makeInput({ rows }));

    expect(report.omissions).toEqual([...LANE_USAGE_COST_REPORT_OMISSIONS]);
    expect(report.lanes[0]!.planQuotaAttempts).toBe(1);
    expect(report.totals.planQuotaAttempts).toBe(1);
    expect(report.totals.meteredUsd).toBe(2);
    expect(report.totals.planEstimateUsd).toBe(4);
    expect(report.totals.unknownCostCount).toBe(1);
    expect(report.bySeat).toHaveLength(3);
    expect(report.bySeat[0]).toMatchObject({
      model: 'model-a', billing: 'metered', planQuota: false, attemptCount: 1, meteredUsd: 2,
    });
    expect(report.bySeat[1]).toMatchObject({
      model: 'model-b', billing: 'plan', planQuota: true, attemptCount: 1, planEstimateUsd: 4,
    });
    expect(report.bySeat[2]).toMatchObject({
      model: 'model-b', billing: 'unknown', planQuota: false, attemptCount: 1, runnerMinutes: null,
    });
    expect(report.mergedLanes.byTier.map((tier) => tier.tier)).toEqual([1, 2, null]);
  });

  it('produces identical deterministic output regardless of row or runMeta input order without mutating frozen inputs', () => {
    const rows = [
      Object.freeze(makeRow({ attemptId: 'a1', runId: 'r1', costUsd: 2 })),
      Object.freeze(makeRow({ attemptId: 'a2', runId: 'r2', costUsd: 3 })),
      Object.freeze(makeRow({ attemptId: 'a3', runId: null, costUsd: 4 })),
    ];
    const runMeta = [
      Object.freeze(makeMeta({ runId: 'r1', finalState: 'merged' })),
      Object.freeze(makeMeta({ runId: 'r2', finalState: 'stopped', tier: 2, fixRounds: 1, parkCount: 2 })),
    ];
    const base = makeInput({ rows, runMeta, infraUsdPerHourEstimate: 60 });
    const frozen = Object.freeze({
      ...base,
      rows: Object.freeze(rows),
      runMeta: Object.freeze(runMeta),
    });
    const before = JSON.stringify({ rows, runMeta });

    const first = buildLaneUsageCostReport(frozen, isProxy);
    const shuffled = buildLaneUsageCostReport({
      ...frozen,
      rows: Object.freeze([...rows].reverse()),
      runMeta: Object.freeze([...runMeta].reverse()),
    }, isProxy);

    expect(first.ok).toBe(true);
    expect(shuffled).toEqual(first);
    expect(JSON.stringify({ rows, runMeta })).toBe(before);
    expect(Object.isFrozen(frozen)).toBe(true);
  });

  it('totals one lane identically under any row order even when floating-point rounding would differ', () => {
    // `1 + 1e-16 + 1e-16 === 1` but `1e-16 + 1e-16 + 1 !== 1`: the same
    // multiset of costs must produce a bit-identical total in any input order.
    const costs = [1, 1e-16, 1e-16];
    const rowsFor = (order: readonly number[]) =>
      order.map((index) =>
        makeRow({ attemptId: `a${index}`, runId: 'r1', costUsd: costs[index]!, costBasis: 'metered' }),
      );
    const baseline = okOrThrow(makeInput({ rows: rowsFor([0, 1, 2]) }));
    const reordered = okOrThrow(makeInput({ rows: rowsFor([2, 1, 0]) }));
    const rotated = okOrThrow(makeInput({ rows: rowsFor([1, 2, 0]) }));

    expect(baseline.lanes[0]!.cost.meteredUsd).toBe(reordered.lanes[0]!.cost.meteredUsd);
    expect(baseline.lanes[0]!.cost.meteredUsd).toBe(rotated.lanes[0]!.cost.meteredUsd);
    expect(baseline.totals.meteredUsd).toBe(reordered.totals.meteredUsd);
    expect(baseline.totals.meteredUsd).toBe(rotated.totals.meteredUsd);
  });

  it('refuses null, undefined, wrong primitives, sparse array holes, lying length, hostile getters, Proxy, prototype-polluting keys, and oversized inputs without invoking getters', () => {
    expect(buildLaneUsageCostReport(null, isProxy)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(buildLaneUsageCostReport(undefined, isProxy)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(buildLaneUsageCostReport(42, isProxy)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(buildLaneUsageCostReport('input', isProxy)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(buildLaneUsageCostReport([], isProxy)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(buildLaneUsageCostReport(new Proxy(makeInput(), {}), isProxy)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(buildLaneUsageCostReport(makeInput(), undefined as never)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(buildLaneUsageCostReport(makeInput(), () => { throw new Error('detector'); })).toEqual({
      ok: false, reason: 'invalid-input',
    });

    const extra = makeInput() as unknown as Record<string, unknown>;
    extra.extra = 1;
    expect(buildLaneUsageCostReport(extra, isProxy)).toEqual({ ok: false, reason: 'invalid-input' });

    const polluted = makeInput() as unknown as Record<string, unknown>;
    Object.defineProperty(polluted, '__proto__', { value: {}, enumerable: true });
    expect(buildLaneUsageCostReport(polluted, isProxy)).toEqual({ ok: false, reason: 'invalid-input' });

    const missing = makeInput() as unknown as Record<string, unknown>;
    delete missing.generatedAtIso;
    expect(buildLaneUsageCostReport(missing, isProxy)).toEqual({ ok: false, reason: 'invalid-input' });

    let getterCalls = 0;
    const hostile = makeInput() as unknown as Record<string, unknown>;
    Object.defineProperty(hostile, 'windowEndIso', {
      enumerable: true,
      get: () => {
        getterCalls += 1;
        return '2026-10-16T00:00:00.000Z';
      },
    });
    expect(buildLaneUsageCostReport(hostile, isProxy)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(getterCalls).toBe(0);

    const holes = new Array<LaneUsageLogRow>(2);
    holes[0] = makeRow();
    expect(buildLaneUsageCostReport(makeInput({ rows: holes }), isProxy)).toEqual({
      ok: false, reason: 'invalid-rows-array',
    });

    const lying = [makeRow()];
    Object.defineProperty(lying, 'length', { value: 2 });
    expect(buildLaneUsageCostReport(makeInput({ rows: lying }), isProxy)).toEqual({
      ok: false, reason: 'invalid-rows-array',
    });

    const indexGetter = [makeRow()];
    Object.defineProperty(indexGetter, '0', {
      enumerable: true,
      get: () => {
        getterCalls += 1;
        return makeRow();
      },
    });
    expect(buildLaneUsageCostReport(makeInput({ rows: indexGetter }), isProxy)).toEqual({
      ok: false, reason: 'invalid-rows-array',
    });
    expect(getterCalls).toBe(0);

    expect(buildLaneUsageCostReport(
      makeInput({ rows: new Proxy([makeRow()], {}) }),
      isProxy,
    )).toEqual({ ok: false, reason: 'invalid-rows-array' });

    const pollutedRows = [makeRow()] as unknown as Record<string, unknown>;
    Object.defineProperty(pollutedRows, 'constructor', { value: 1, enumerable: true });
    expect(buildLaneUsageCostReport(makeInput({ rows: [pollutedRows as unknown as LaneUsageLogRow] }), isProxy)).toEqual({
      ok: false, reason: 'invalid-rows-array',
    });

    expect(buildLaneUsageCostReport(makeInput({
      rows: new Array<LaneUsageLogRow>(LANE_USAGE_LOG_MAX_ROWS + 1).fill(makeRow()),
    }), isProxy)).toEqual({ ok: false, reason: 'too-many-rows' });

    expect(buildLaneUsageCostReport(makeInput({
      rows: [Object.assign(makeRow(), { unexpected: true }) as LaneUsageLogRow],
    }), isProxy)).toEqual({ ok: false, reason: 'invalid-row' });
  });

  it('refuses invalid window bounds, negative or non-finite numbers, invalid runMeta, and numeric overflow with typed reasons', () => {
    const invalidWindow = makeInput({ windowStartIso: '2026-10-17T00:00:00.000Z' });
    expect(buildLaneUsageCostReport(invalidWindow, isProxy)).toEqual({ ok: false, reason: 'invalid-window' });
    expect(buildLaneUsageCostReport(makeInput({ windowStartIso: '2026-10-15 00:00:00' }), isProxy)).toEqual({
      ok: false, reason: 'invalid-window',
    });
    expect(buildLaneUsageCostReport(makeInput({ generatedAtIso: 'nope' }), isProxy)).toEqual({
      ok: false, reason: 'invalid-window',
    });

    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, -0]) {
      expect(buildLaneUsageCostReport(makeInput({ infraUsdPerHourEstimate: bad }), isProxy)).toEqual({
        ok: false, reason: 'invalid-input',
      });
      expect(buildLaneUsageCostReport(makeInput({ infraUsdMeasured: bad }), isProxy)).toEqual({
        ok: false, reason: 'invalid-input',
      });
      expect(buildLaneUsageCostReport(makeInput({ infraMinutes: bad }), isProxy)).toEqual({
        ok: false, reason: 'invalid-input',
      });
    }
    expect(buildLaneUsageCostReport(makeInput({
      infraRateSource: 'label', infraUsdPerHourEstimate: null,
    }), isProxy)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(buildLaneUsageCostReport(makeInput({
      infraRateSource: 'bad\nlabel', infraUsdPerHourEstimate: 60,
    }), isProxy)).toEqual({ ok: false, reason: 'invalid-input' });

    const badMeta = [
      { ...makeMeta(), tier: 3 },
      { ...makeMeta(), finalState: 'flying' },
      { ...makeMeta(), fixRounds: -1 },
      { ...makeMeta(), parkCount: -1 },
      { ...makeMeta(), extra: 1 },
      { ...makeMeta(), runId: 'duplicate-run' },
      { ...makeMeta(), runId: 'duplicate-run' },
    ] as unknown as readonly LaneUsageCostReportRunMeta[];
    for (const runMeta of badMeta.slice(0, 5)) {
      expect(buildLaneUsageCostReport(makeInput({ runMeta: [runMeta] }), isProxy)).toEqual({
        ok: false, reason: 'invalid-run-meta',
      });
    }
    expect(buildLaneUsageCostReport(makeInput({ runMeta: badMeta.slice(5) }), isProxy)).toEqual({
      ok: false, reason: 'invalid-run-meta',
    });
    const holeyMeta = new Array<LaneUsageCostReportRunMeta>(1);
    expect(buildLaneUsageCostReport(makeInput({ runMeta: holeyMeta }), isProxy)).toEqual({
      ok: false, reason: 'invalid-run-meta',
    });

    const overflowingRate = buildLaneUsageCostReport(makeInput({
      rows: [makeRow({ runnerMinutes: 120 })],
      infraUsdPerHourEstimate: Number.MAX_VALUE,
    }), isProxy);
    expect(overflowingRate).toEqual({ ok: false, reason: 'overflow' });

    const overflowingLaneCost = buildLaneUsageCostReport(makeInput({
      rows: [makeRow({ costUsd: Number.MAX_VALUE, runnerMinutes: 60 })],
      infraUsdPerHourEstimate: 1e308,
    }), isProxy);
    expect(overflowingLaneCost).toEqual({ ok: false, reason: 'overflow' });

    const overflowingTotals = buildLaneUsageCostReport(makeInput({
      rows: [
        makeRow({ runId: 'r1', attemptId: 'a1', costUsd: 1e308 }),
        makeRow({ runId: 'r2', attemptId: 'a2', costUsd: 1e308 }),
      ],
    }), isProxy);
    expect(overflowingTotals).toEqual({ ok: false, reason: 'overflow' });
  });
});
