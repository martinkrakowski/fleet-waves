import { describe, expect, it } from 'vitest';

import {
  buildRepeatedFailureReport,
  REPEATED_FAILURE_MAX_ENTRIES,
  REPEATED_FAILURE_MAX_RUNS,
} from '../repeated-failure-report.js';
import type {
  RepeatedFailureReportInput,
  RepeatedFailureReportResult,
  RepeatedFailureRun,
} from '../repeated-failure-report.js';
import {
  laneRunConductEntry,
  laneRunResultEntry,
} from '../lane-run-step-facts.js';
import type { LaneRunResultReasonCode } from '../lane-run-step-facts.js';
import type { LaneRunGateFailure, LaneRunJournalEntryRecord } from '../lane-run-journal.js';
import type { SpendLedgerRow } from '../spend-ledger.js';

const START = '2026-12-20T00:00:00.000Z';
const END = '2026-12-27T00:00:00.000Z';
const PREVIOUS_START = '2026-12-13T00:00:00.000Z';

let entrySequence = 0;
function nextEntryId(): string {
  entrySequence += 1;
  return `entry-${String(entrySequence).padStart(4, '0')}`;
}

function gateFailure(name: string, extra: Partial<LaneRunGateFailure> = {}): LaneRunGateFailure {
  return {
    name,
    exitCode: 1,
    cause: null,
    durationMs: 10,
    outputDigest: null,
    outputTail: null,
    ...extra,
  };
}

function failureEntry(
  runId: string,
  iso: string,
  reasonCode: LaneRunResultReasonCode,
  gate?: LaneRunGateFailure | null,
  detail: string | null = null,
): LaneRunJournalEntryRecord {
  const outcome = reasonCode === 'gate-failed' ? 'completed' : 'refused';
  return laneRunResultEntry(
    nextEntryId(),
    runId,
    `${runId}/r0/gate/0@0123456789ab`,
    outcome,
    reasonCode,
    iso,
    detail,
    gate ?? null,
  );
}

function mergedConduct(runId: string, iso: string): LaneRunJournalEntryRecord {
  return laneRunConductEntry(nextEntryId(), runId, 'merged', iso);
}

function run(runId: string, attemptIds: readonly string[] = []): RepeatedFailureRun {
  return { runId, attemptIds };
}

function spend(
  attemptId: string,
  costUsd: number | null,
  extra: Partial<SpendLedgerRow> = {},
): SpendLedgerRow {
  return {
    attemptId,
    workOrderId: `wo-${attemptId}`,
    runId: null,
    seatId: 'paid-seat',
    seatRole: 'first-pass',
    provider: 'p',
    model: 'p/model-a',
    month: '2026-12',
    tokensInput: 100,
    tokensOutput: 10,
    tokensReasoning: 0,
    tokensCacheRead: 0,
    tokensCacheWrite: 0,
    costUsd,
    costBasis: costUsd === null ? 'unknown' : 'metered',
    recordedAtIso: '2026-12-21T00:00:00.000Z',
    ...extra,
  };
}

function entries(
  pairs: readonly (readonly [string, readonly LaneRunJournalEntryRecord[]])[],
): ReadonlyMap<string, readonly LaneRunJournalEntryRecord[]> {
  return new Map(pairs);
}

function build(overrides: Partial<RepeatedFailureReportInput> = {}): RepeatedFailureReportResult {
  return buildRepeatedFailureReport({
    runs: [],
    entriesByRun: new Map(),
    spend: [],
    startIso: START,
    endIso: END,
    ...overrides,
  });
}

function okReport(result: RepeatedFailureReportResult) {
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error(`expected ok report, got ${result.reason}`);
  }
  return result;
}

describe('buildRepeatedFailureReport', () => {
  it('a run that fails the same check twice counts once', () => {
    const r = run('run-a', ['attempt-a']);
    const result = okReport(build({
      runs: [r],
      entriesByRun: entries([[
        r.runId,
        [
          failureEntry(r.runId, '2026-12-21T10:00:00.000Z', 'gate-failed', gateFailure('command 1: yarn test')),
          failureEntry(r.runId, '2026-12-21T11:00:00.000Z', 'gate-failed', gateFailure('command 1: yarn test')),
        ],
      ]]),
    }));

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({
      signature: 'gate:yarn-test',
      area: 'change',
      runs: 1,
      mergedRuns: 0,
      unmergedMeteredUsd: null,
      attemptsWithoutCost: 1,
      firstAtIso: '2026-12-21T10:00:00.000Z',
      lastAtIso: '2026-12-21T11:00:00.000Z',
      previousRuns: 0,
    });
    expect(result.totals.runsWithSignature).toBe(1);
  });

  it('cost is joined by attempt when the spend row has no run id', () => {
    const r = run('run-b', ['attempt-1', 'attempt-2']);
    const result = okReport(build({
      runs: [r],
      entriesByRun: entries([[r.runId, [failureEntry(r.runId, '2026-12-21T10:00:00.000Z', 'runner-refused')]]]),
      spend: [
        spend('attempt-1', 1.5, { runId: null }),
        spend('attempt-2', 2.25, { runId: null }),
      ],
    }));

    expect(result.rows[0]).toMatchObject({
      signature: 'step:runner-refused',
      unmergedMeteredUsd: 3.75,
      attemptsWithoutCost: 0,
    });
    expect(result.totals.unmergedMeteredUsd).toBe(3.75);
  });

  it('an attempt without a cost row is counted as missing and never as zero', () => {
    const partial = run('run-c', ['attempt-1', 'attempt-2']);
    const unmeasured = run('run-d', ['attempt-3']);
    const result = okReport(build({
      runs: [partial, unmeasured],
      entriesByRun: entries([
        [partial.runId, [failureEntry(partial.runId, '2026-12-21T10:00:00.000Z', 'runner-refused')]],
        [unmeasured.runId, [failureEntry(unmeasured.runId, '2026-12-21T10:00:00.000Z', 'runner-refused')]],
      ]),
      spend: [spend('attempt-1', 2, { runId: null })],
    }));

    expect(result.rows[0]).toMatchObject({
      signature: 'step:runner-refused',
      runs: 2,
      unmergedMeteredUsd: 2,
      attemptsWithoutCost: 2,
    });
    expect(result.totals.unmergedMeteredUsd).toBe(2);
    expect(result.totals.attemptsWithoutCost).toBe(2);

    const missingOnly = okReport(build({
      runs: [run('run-e', ['attempt-4'])],
      entriesByRun: entries([['run-e', [failureEntry('run-e', '2026-12-21T10:00:00.000Z', 'runner-refused')]]]),
    }));
    expect(missingOnly.rows[0]?.unmergedMeteredUsd).toBeNull();
    expect(missingOnly.totals.unmergedMeteredUsd).toBeNull();
    expect(missingOnly.rows[0]?.attemptsWithoutCost).toBe(1);
  });

  it('rows are ordered by unmerged cost, then runs, then signature, with unknown cost last', () => {
    const runs: RepeatedFailureRun[] = [];
    const entriesList: [string, LaneRunJournalEntryRecord[]][] = [];
    const spendList: SpendLedgerRow[] = [];

    const addCase = (runId: string, signatureCode: LaneRunResultReasonCode, cost: number | null) => {
      const attemptId = `attempt-${runId}`;
      runs.push(run(runId, [attemptId]));
      entriesList.push([runId, [failureEntry(runId, '2026-12-21T10:00:00.000Z', signatureCode)]]);
      if (cost !== null) {
        spendList.push(spend(attemptId, cost, { runId: null }));
      }
    };

    addCase('run-1', 'review-unknown', 10);
    addCase('run-2', 'runner-refused', 1);
    addCase('run-3', 'runner-refused', 2);
    addCase('run-4', 'runner-refused', 2);
    addCase('run-5', 'dispatch-unknown', 2);
    addCase('run-6', 'dispatch-unknown', 3);
    addCase('run-7', 'forge-refused', 2);
    addCase('run-8', 'forge-refused', 3);
    for (let index = 9; index <= 13; index += 1) {
      addCase(`run-${index}`, 'ci-failed', null);
    }

    const result = okReport(build({
      runs,
      entriesByRun: new Map(entriesList),
      spend: spendList,
    }));

    expect(result.rows.map((row) => row.signature)).toEqual([
      'step:review-unknown',
      'step:runner-refused',
      'step:dispatch-unknown',
      'step:forge-refused',
      'step:ci-failed',
    ]);
    expect(result.rows.map((row) => [row.unmergedMeteredUsd, row.runs])).toEqual([
      [10, 1],
      [5, 3],
      [5, 2],
      [5, 2],
      [null, 5],
    ]);
  });

  it('the output tail and the detail never appear in the result', () => {
    const marker = 'deadbeefcafe';
    const r = run('run-f', ['attempt-f']);
    const result = okReport(build({
      runs: [r],
      entriesByRun: entries([[
        r.runId,
        [
          laneRunResultEntry(
            nextEntryId(),
            r.runId,
            `${r.runId}/r0/gate/0@0123456789ab`,
            'completed',
            'gate-failed',
            '2026-12-21T10:00:00.000Z',
            marker,
            gateFailure('diff-check', {
              outputTail: `tail ${marker}`,
              outputDigest: marker.repeat(6).slice(0, 64),
            }),
          ),
        ],
      ]]),
    }));

    expect(result.rows[0]).toMatchObject({ signature: 'gate:diff-check', area: 'manual' });
    expect(JSON.stringify(result)).not.toContain(marker);
  });

  it('the previous period is counted apart and its end is excluded', () => {
    const prevOnly = run('run-g');
    const prevStart = run('run-h');
    const currentStart = run('run-i');
    const result = okReport(build({
      runs: [prevOnly, prevStart, currentStart],
      entriesByRun: entries([
        [prevOnly.runId, [failureEntry(prevOnly.runId, '2026-12-15T00:00:00.000Z', 'runner-refused')]],
        [prevStart.runId, [failureEntry(prevStart.runId, PREVIOUS_START, 'runner-refused')]],
        [currentStart.runId, [failureEntry(currentStart.runId, START, 'runner-refused')]],
      ]),
    }));

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({
      signature: 'step:runner-refused',
      runs: 1,
      previousRuns: 2,
    });
    expect(result.totals.runsWithSignature).toBe(1);
  });

  it('an unknown gate command is in the change area and a runner refusal in the platform area', () => {
    const r = run('run-j');
    const result = okReport(build({
      runs: [r],
      entriesByRun: entries([[
        r.runId,
        [
          failureEntry(r.runId, '2026-12-21T10:00:00.000Z', 'gate-failed', gateFailure('command 1: yarn test')),
          failureEntry(r.runId, '2026-12-21T11:00:00.000Z', 'runner-refused'),
        ],
      ]]),
    }));

    const gateRow = result.rows.find((row) => row.signature === 'gate:yarn-test');
    const runnerRow = result.rows.find((row) => row.signature === 'step:runner-refused');
    expect(gateRow?.area).toBe('change');
    expect(runnerRow?.area).toBe('platform');
  });

  it('a run is merged when its last conduct entry says merged', () => {
    const r = run('run-l', ['attempt-l']);
    const result = okReport(build({
      runs: [r],
      entriesByRun: entries([[
        r.runId,
        [
          failureEntry(r.runId, '2026-12-21T10:00:00.000Z', 'runner-refused'),
          mergedConduct(r.runId, '2026-12-22T00:00:00.000Z'),
        ],
      ]]),
      spend: [spend('attempt-l', 4, { runId: null })],
    }));

    expect(result.rows[0]).toMatchObject({
      signature: 'step:runner-refused',
      runs: 1,
      mergedRuns: 1,
      unmergedMeteredUsd: null,
      attemptsWithoutCost: 0,
    });
    expect(result.totals.unmergedMeteredUsd).toBeNull();
  });

  it('totals include the cost of unmerged runs that have no failure signature', () => {
    const measured = run('run-m', ['attempt-m1', 'attempt-m2']);
    const missing = run('run-n', ['attempt-n1']);
    const unseen = run('run-o', ['attempt-o1']);
    const passedEntry = (runId: string): LaneRunJournalEntryRecord =>
      laneRunResultEntry(
        nextEntryId(),
        runId,
        `${runId}/r0/gate/0@0123456789ab`,
        'completed',
        'gate-passed',
        '2026-12-21T10:00:00.000Z',
      );
    const result = okReport(build({
      runs: [measured, missing, unseen],
      entriesByRun: entries([
        [measured.runId, [passedEntry(measured.runId)]],
        [missing.runId, [passedEntry(missing.runId)]],
      ]),
      spend: [
        spend('attempt-m1', 2, { runId: null }),
        spend('attempt-m2', 3, { runId: null }),
        spend('attempt-o1', 100, { runId: null }),
      ],
    }));

    expect(result.totals).toEqual({
      runsSeen: 2,
      runsWithSignature: 0,
      unmergedRunsWithoutSignature: 2,
      unmergedMeteredUsd: 5,
      attemptsWithoutCost: 1,
    });
  });

  it('a period that ends before it starts is refused as invalid-period', () => {
    expect(build({ startIso: END, endIso: START })).toEqual({ ok: false, reason: 'invalid-period' });
    expect(build({ startIso: START, endIso: START })).toEqual({ ok: false, reason: 'invalid-period' });
  });

  it('more runs or entries than the limit are refused as too-large', () => {
    const tooManyRuns = Array.from(
      { length: REPEATED_FAILURE_MAX_RUNS + 1 },
      (_, index) => run(`run-${index}`),
    );
    expect(build({ runs: tooManyRuns })).toEqual({ ok: false, reason: 'too-large' });

    const one = failureEntry('run-k', '2026-12-21T10:00:00.000Z', 'runner-refused');
    const tooManyEntries = new Array<LaneRunJournalEntryRecord>(REPEATED_FAILURE_MAX_ENTRIES + 1).fill(one);
    expect(build({
      runs: [run('run-k')],
      entriesByRun: entries([['run-k', tooManyEntries]]),
    })).toEqual({ ok: false, reason: 'too-large' });
  });
});
