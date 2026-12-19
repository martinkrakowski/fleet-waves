/**
 * WO9 tests for `deriveWorkOrderingComparison` and
 * `deriveWorkOrderingMetricsReport`: hostile input refusal, strict
 * validation, the wave-1 agreement, the idle slot-minutes (measured and
 * replayed), the metrics report against its trailing baseline and the Phase 3
 * gate. Every title states what its body asserts.
 */

import * as types from 'node:util/types';
import { describe, expect, it } from 'vitest';

import {
  DEFAULT_ORDERING_GATE_THRESHOLDS,
  MAX_METRICS_IDLE_OBSERVATIONS,
  MAX_METRICS_ID_LENGTH,
  MAX_METRICS_JOURNAL_ENTRIES,
  MAX_METRICS_RUNS,
  MAX_METRICS_STARTS,
  WORK_ORDERING_METRICS_SNAPSHOT_LIMITS,
  deriveWorkOrderingComparison,
  deriveWorkOrderingMetricsReport,
} from '../work-ordering-metrics.js';

const isProxy = types.isProxy;

const NOW = '2026-12-10T00:00:00.000Z';
const SUGGESTED_AT = '2026-12-01T00:00:00.000Z';

function waves(): { workOrderId: string; wave: number; position: number }[] {
  return [
    { workOrderId: 'wo-a', wave: 1, position: 1 },
    { workOrderId: 'wo-b', wave: 1, position: 2 },
    { workOrderId: 'wo-c', wave: 2, position: 1 },
  ];
}

function suggestion(): Record<string, unknown> {
  return {
    recordId: 'sug-1',
    projectId: 'proj-1',
    recordedAtIso: SUGGESTED_AT,
    waves: waves(),
  };
}

function comparisonInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    recordId: 'cmp-1',
    projectId: 'proj-1',
    nowIso: NOW,
    suggestion: suggestion(),
    starts: [],
    ...overrides,
  };
}

function metricRun(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    runId: 'run-1',
    workOrderId: 'wo-a',
    createdAtIso: '2026-12-02T00:00:00.000Z',
    terminalState: 'merged',
    endedAtIso: '2026-12-02T06:00:00.000Z',
    parkCount: 0,
    fixRounds: 0,
    overlapWaits: 0,
    ...overrides,
  };
}

function metricsInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    projectId: 'proj-1',
    fromIso: '2026-12-01T00:00:00.000Z',
    toIso: '2026-12-08T00:00:00.000Z',
    baselineFromIso: '2026-11-24T00:00:00.000Z',
    baselineToIso: '2026-12-01T00:00:00.000Z',
    sources: {
      journal: 'read',
      runs: 'read',
      runJournal: 'read',
      workOrders: 'read',
      traces: 'read',
    },
    journalEntries: [],
    runs: [],
    ...overrides,
  };
}

function comparisonEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'comparison',
    recordId: 'cmp-1',
    recordedAtIso: '2026-12-02T00:00:00.000Z',
    suggestionId: 'sug-1',
    inWave1Count: 3,
    totalStartedCount: 4,
    idleSlotMinutes: 60,
    ...overrides,
  };
}

describe('deriveWorkOrderingComparison', () => {
  describe('hostile and malformed input', () => {
    it('refuses null, undefined, wrong primitives, sparse arrays, lying length, and prototype-polluting keys', () => {
      expect(deriveWorkOrderingComparison(null, isProxy)).toMatchObject({ ok: false, reason: 'invalid-input', path: null });
      expect(deriveWorkOrderingComparison(undefined, isProxy)).toMatchObject({ ok: false, reason: 'invalid-input', path: null });
      expect(deriveWorkOrderingComparison('starts', isProxy)).toMatchObject({ ok: false, reason: 'invalid-input', path: null });
      expect(deriveWorkOrderingComparison(7, isProxy)).toMatchObject({ ok: false, reason: 'invalid-input', path: null });
      expect(deriveWorkOrderingComparison(true, isProxy)).toMatchObject({ ok: false, reason: 'invalid-input', path: null });

      // A sparse array inside `starts` is a hole, never an absent element.
      const sparse: unknown[] = [{ workOrderId: 'wo-a', startedAtIso: '2026-12-02T00:00:00.000Z' }];
      sparse[2] = { workOrderId: 'wo-c', startedAtIso: '2026-12-03T00:00:00.000Z' };
      expect(deriveWorkOrderingComparison(comparisonInput({ starts: sparse }), isProxy)).toMatchObject({
        ok: false,
        reason: 'hostile-input',
      });

      // An array-like object with a lying length is malformed, not an array.
      expect(
        deriveWorkOrderingComparison(
          comparisonInput({ starts: { length: 1_000_000, 0: { workOrderId: 'wo-a', startedAtIso: '2026-12-02T00:00:00.000Z' } } }),
          isProxy,
        ),
      ).toMatchObject({ ok: false, reason: 'invalid-input', path: '.starts' });

      // A prototype-polluting key is refused by name, never read.
      const polluting: Record<string, unknown> = comparisonInput();
      Object.defineProperty(polluting, '__proto__', { value: [], enumerable: true, configurable: true, writable: true });
      expect(deriveWorkOrderingComparison(polluting, isProxy)).toMatchObject({ ok: false, reason: 'invalid-input', path: '.__proto__' });
      expect(
        deriveWorkOrderingComparison(comparisonInput({ constructor: 'x' }), isProxy),
      ).toMatchObject({ ok: false, reason: 'invalid-input', path: '.constructor' });
      expect(
        deriveWorkOrderingComparison(comparisonInput({ prototype: 'x' }), isProxy),
      ).toMatchObject({ ok: false, reason: 'invalid-input', path: '.prototype' });

      // The same rules hold for the metrics calculator.
      expect(deriveWorkOrderingMetricsReport(null, isProxy)).toMatchObject({ ok: false, reason: 'invalid-input', path: null });
      expect(deriveWorkOrderingMetricsReport(undefined, isProxy)).toMatchObject({ ok: false, reason: 'invalid-input', path: null });
      expect(deriveWorkOrderingMetricsReport(7, isProxy)).toMatchObject({ ok: false, reason: 'invalid-input', path: null });
      const pollutingMetrics: Record<string, unknown> = metricsInput();
      Object.defineProperty(pollutingMetrics, '__proto__', { value: [], enumerable: true, configurable: true, writable: true });
      expect(deriveWorkOrderingMetricsReport(pollutingMetrics, isProxy)).toMatchObject({
        ok: false,
        reason: 'invalid-input',
        path: '.__proto__',
      });
    });

    it('refuses a non-iterable where an array is declared and a wrong-typed field as invalid-input', () => {
      // A declared array that is not an array is malformed input, never an
      // empty collection.
      expect(deriveWorkOrderingComparison(comparisonInput({ starts: 'not-an-array' }), isProxy)).toMatchObject({
        ok: false,
        reason: 'invalid-input',
        path: '.starts',
      });
      expect(deriveWorkOrderingComparison(comparisonInput({ idleObservations: 7 }), isProxy)).toMatchObject({
        ok: false,
        reason: 'invalid-input',
        path: '.idleObservations',
      });
      expect(
        deriveWorkOrderingComparison(
          comparisonInput({ suggestion: { ...suggestion(), waves: { length: 2 } } }),
          isProxy,
        ),
      ).toMatchObject({ ok: false, reason: 'invalid-input', path: 'suggestion.waves' });

      // A wrong-typed field inside a row is refused at that row.
      const wrongWave = comparisonInput();
      const suggestionWithWrongWave = { ...suggestion(), waves: [{ workOrderId: 'wo-a', wave: 'one', position: 1 }] };
      wrongWave['suggestion'] = suggestionWithWrongWave;
      expect(deriveWorkOrderingComparison(wrongWave, isProxy)).toMatchObject({
        ok: false,
        reason: 'invalid-input',
        path: 'suggestion.waves[0].wave',
      });
      expect(
        deriveWorkOrderingComparison(
          comparisonInput({ starts: [{ workOrderId: 'wo-a', startedAtIso: 'not-a-time' }] }),
          isProxy,
        ),
      ).toMatchObject({ ok: false, reason: 'invalid-input', path: 'starts[0].startedAtIso' });

      // The metrics calculator refuses the same shapes.
      expect(deriveWorkOrderingMetricsReport(metricsInput({ journalEntries: 'not-an-array' }), isProxy)).toMatchObject({
        ok: false,
        reason: 'invalid-input',
        path: '.journalEntries',
      });
      expect(deriveWorkOrderingMetricsReport(metricsInput({ runs: { length: 1 } }), isProxy)).toMatchObject({
        ok: false,
        reason: 'invalid-input',
        path: '.runs',
      });
    });

    it('refuses an over-long id as invalid-input', () => {
      const tooLong = `a${'b'.repeat(MAX_METRICS_ID_LENGTH)}`;
      expect(deriveWorkOrderingComparison(comparisonInput({ recordId: tooLong }), isProxy)).toMatchObject({
        ok: false,
        reason: 'invalid-input',
        path: '.recordId',
      });
      expect(deriveWorkOrderingMetricsReport(metricsInput({ projectId: tooLong }), isProxy)).toMatchObject({
        ok: false,
        reason: 'invalid-input',
        path: '.projectId',
      });
    });

    it('refuses a symbol key, a non-enumerable key, and a cycle as hostile-input', () => {
      const symbolKeyed: Record<string, unknown> = comparisonInput();
      Object.defineProperty(symbolKeyed, Symbol('hidden'), {
        value: 1,
        enumerable: true,
        configurable: true,
        writable: true,
      });
      expect(deriveWorkOrderingComparison(symbolKeyed, isProxy)).toMatchObject({
        ok: false,
        reason: 'hostile-input',
        path: null,
      });

      const hiddenKey: Record<string, unknown> = comparisonInput();
      Object.defineProperty(hiddenKey, 'hidden', { value: 1, enumerable: false, configurable: true, writable: true });
      expect(deriveWorkOrderingComparison(hiddenKey, isProxy)).toMatchObject({
        ok: false,
        reason: 'hostile-input',
        path: 'hidden',
      });

      const cyclic: Record<string, unknown> = comparisonInput();
      cyclic['self'] = cyclic;
      expect(deriveWorkOrderingComparison(cyclic, isProxy)).toMatchObject({
        ok: false,
        reason: 'hostile-input',
        path: 'self',
      });
    });

    it('refuses Proxy and throwing getters with zero trap or getter invocations', () => {
      let traps = 0;
      const proxy = new Proxy(comparisonInput(), {
        get() { traps += 1; return undefined; },
        has() { traps += 1; return false; },
        ownKeys() { traps += 1; return []; },
        getOwnPropertyDescriptor() { traps += 1; return undefined; },
      });
      expect(deriveWorkOrderingComparison(proxy, isProxy)).toMatchObject({ ok: false, reason: 'hostile-input', path: null });
      expect(traps).toBe(0);

      let getterRuns = 0;
      const getter: Record<string, unknown> = comparisonInput();
      Object.defineProperty(getter, 'nowIso', {
        enumerable: true,
        configurable: true,
        get() { getterRuns += 1; throw new Error('no'); },
      });
      expect(deriveWorkOrderingComparison(getter, isProxy)).toMatchObject({ ok: false, reason: 'hostile-input' });
      expect(getterRuns).toBe(0);

      let detectorCalls = 0;
      const throwingDetector = (value: unknown): boolean => {
        detectorCalls += 1;
        if (value === WORK_ORDERING_METRICS_SNAPSHOT_LIMITS) {
          return false;
        }
        throw new Error('detector');
      };
      expect(deriveWorkOrderingComparison(comparisonInput(), throwingDetector)).toMatchObject({
        ok: false,
        reason: 'hostile-input',
      });
      expect(detectorCalls).toBeGreaterThan(0);
      expect(traps).toBe(0);
      expect(getterRuns).toBe(0);
    });

    it('refuses oversized comparison and metrics inputs before scanning', () => {
      const manyStarts: unknown[] = [];
      for (let index = 0; index <= MAX_METRICS_STARTS; index += 1) {
        manyStarts.push({ workOrderId: `wo-${index}`, startedAtIso: '2026-12-02T00:00:00.000Z' });
      }
      expect(deriveWorkOrderingComparison(comparisonInput({ starts: manyStarts }), isProxy)).toMatchObject({
        ok: false,
        reason: 'input-too-large',
        path: '.starts',
      });

      // An array past the snapshot's own cap is refused before its first
      // element is read, so a getter on it never runs.
      let elementRuns = 0;
      const oversized: unknown[] = new Array(WORK_ORDERING_METRICS_SNAPSHOT_LIMITS.maxArrayLength + 1);
      oversized.fill({ workOrderId: 'wo-a', startedAtIso: '2026-12-02T00:00:00.000Z' });
      Object.defineProperty(oversized, 0, {
        enumerable: true,
        configurable: true,
        get() { elementRuns += 1; throw new Error('no'); },
      });
      expect(deriveWorkOrderingComparison(comparisonInput({ starts: oversized }), isProxy)).toMatchObject({
        ok: false,
        reason: 'input-too-large',
      });
      expect(elementRuns).toBe(0);

      const manyEntries: unknown[] = [];
      for (let index = 0; index <= MAX_METRICS_JOURNAL_ENTRIES; index += 1) {
        manyEntries.push(comparisonEntry({ recordId: `cmp-${index}` }));
      }
      expect(deriveWorkOrderingMetricsReport(metricsInput({ journalEntries: manyEntries }), isProxy)).toMatchObject({
        ok: false,
        reason: 'input-too-large',
        path: 'journalEntries',
      });

      const manyRuns: unknown[] = [];
      for (let index = 0; index <= MAX_METRICS_RUNS; index += 1) {
        manyRuns.push(metricRun({ runId: `run-${index}` }));
      }
      expect(deriveWorkOrderingMetricsReport(metricsInput({ runs: manyRuns }), isProxy)).toMatchObject({
        ok: false,
        reason: 'input-too-large',
        path: 'runs',
      });

      const manyObservations: unknown[] = [];
      for (let index = 0; index <= MAX_METRICS_IDLE_OBSERVATIONS; index += 1) {
        manyObservations.push({ durationMinutes: 1, freeSlots: 1, readyAdmissibleCount: 1 });
      }
      expect(
        deriveWorkOrderingComparison(comparisonInput({ idleObservations: manyObservations }), isProxy),
      ).toMatchObject({ ok: false, reason: 'input-too-large', path: '.idleObservations' });
    });
  });

  describe('the comparison itself', () => {
    it('computes wave-1 agreement rate and excludes starts outside the suggestion window', () => {
      const result = deriveWorkOrderingComparison(
        comparisonInput({
          starts: [
            { workOrderId: 'wo-a', startedAtIso: '2026-12-02T00:00:00.000Z' },
            { workOrderId: 'wo-b', startedAtIso: '2026-12-03T00:00:00.000Z' },
            { workOrderId: 'wo-c', startedAtIso: '2026-12-04T00:00:00.000Z' },
            { workOrderId: 'wo-d', startedAtIso: '2026-12-05T00:00:00.000Z' },
            // Before the suggestion: not a start of that suggestion.
            { workOrderId: 'wo-e', startedAtIso: '2025-12-31T23:59:59.999Z' },
            // Exactly at the suggestion's instant: the suggestion was not yet recorded.
            { workOrderId: 'wo-f', startedAtIso: SUGGESTED_AT },
            // After `nowIso`: not started yet.
            { workOrderId: 'wo-g', startedAtIso: '2026-12-10T00:00:00.001Z' },
            // A second start of the same unit is one unit.
            { workOrderId: 'wo-a', startedAtIso: '2026-12-06T00:00:00.000Z' },
          ],
        }),
        isProxy,
      );
      expect(result).toMatchObject({
        ok: true,
        comparison: {
          kind: 'comparison',
          recordId: 'cmp-1',
          projectId: 'proj-1',
          recordedAtIso: NOW,
          suggestionId: 'sug-1',
          startedWorkOrderIds: ['wo-a', 'wo-b', 'wo-c', 'wo-d'],
          inWave1Count: 2,
          totalStartedCount: 4,
        },
        agreementRate: 0.5,
      });
      // The started ids are listed in code-unit order, not in start order.
      const sorted = deriveWorkOrderingComparison(
        comparisonInput({
          starts: [
            { workOrderId: 'wo-c', startedAtIso: '2026-12-02T00:00:00.000Z' },
            { workOrderId: 'wo-a', startedAtIso: '2026-12-03T00:00:00.000Z' },
            { workOrderId: 'wo-b', startedAtIso: '2026-12-04T00:00:00.000Z' },
          ],
        }),
        isProxy,
      );
      expect(sorted).toMatchObject({ ok: true, comparison: { startedWorkOrderIds: ['wo-a', 'wo-b', 'wo-c'] } });
    });

    it('keeps idleSlotMinutes null when observations are absent rather than defaulting to zero', () => {
      const withoutObservations = deriveWorkOrderingComparison(comparisonInput(), isProxy);
      expect(withoutObservations).toMatchObject({
        ok: true,
        comparison: { idleSlotMinutes: null, inWave1Count: 0, totalStartedCount: 0 },
        agreementRate: null,
        replayedIdleSlotMinutes: null,
      });

      const explicitNull = deriveWorkOrderingComparison(comparisonInput({ idleObservations: null }), isProxy);
      expect(explicitNull).toMatchObject({ ok: true, comparison: { idleSlotMinutes: null } });
      expect(explicitNull).toMatchObject({ replayedIdleSlotMinutes: null });

      // With observations the measured and the replayed totals are numbers: the
      // wave-1 units (two of them) would have taken both free slots.
      const measured = deriveWorkOrderingComparison(
        comparisonInput({
          idleObservations: [{ durationMinutes: 10, freeSlots: 2, readyAdmissibleCount: 1 }],
        }),
        isProxy,
      );
      expect(measured).toMatchObject({
        ok: true,
        comparison: { idleSlotMinutes: 20 },
        replayedIdleSlotMinutes: 0,
      });

      // An observation without a ready admissible unit is not idle time.
      const notIdle = deriveWorkOrderingComparison(
        comparisonInput({
          idleObservations: [{ durationMinutes: 10, freeSlots: 2, readyAdmissibleCount: 0 }],
        }),
        isProxy,
      );
      expect(notIdle).toMatchObject({ ok: true, comparison: { idleSlotMinutes: 0 } });
    });

    it('replays idle slot minutes for every observation, including one without ready admissible units', () => {
      const result = deriveWorkOrderingComparison(
        comparisonInput({
          suggestion: {
            ...suggestion(),
            waves: [{ workOrderId: 'wo-c', wave: 2, position: 1 }],
          },
          idleObservations: [{ durationMinutes: 10, freeSlots: 2, readyAdmissibleCount: 0 }],
        }),
        isProxy,
      );

      expect(result).toMatchObject({
        ok: true,
        comparison: { idleSlotMinutes: 0 },
        replayedIdleSlotMinutes: 20,
      });
    });
  });
});

describe('deriveWorkOrderingMetricsReport', () => {
  describe('hostile and malformed input', () => {
    it('refuses a reversed or invalid metrics window as invalid-input', () => {
      // The window must run forwards.
      expect(
        deriveWorkOrderingMetricsReport(
          metricsInput({ fromIso: '2026-12-08T00:00:00.000Z', toIso: '2026-12-01T00:00:00.000Z' }),
          isProxy,
        ),
      ).toMatchObject({ ok: false, reason: 'invalid-input', path: '.toIso' });

      // The baseline window must run forwards too.
      expect(
        deriveWorkOrderingMetricsReport(
          metricsInput({ baselineFromIso: '2026-12-01T00:00:00.000Z', baselineToIso: '2026-11-24T00:00:00.000Z' }),
          isProxy,
        ),
      ).toMatchObject({ ok: false, reason: 'invalid-input', path: '.baselineToIso' });

      // The baseline must end at or before the window starts.
      expect(
        deriveWorkOrderingMetricsReport(
          metricsInput({ baselineToIso: '2026-12-02T00:00:00.000Z' }),
          isProxy,
        ),
      ).toMatchObject({ ok: false, reason: 'invalid-input', path: '.baselineToIso' });

      // A date that names no calendar instant is malformed, not a window.
      expect(
        deriveWorkOrderingMetricsReport(
          metricsInput({ fromIso: '2026-02-30T00:00:00.000Z' }),
          isProxy,
        ),
      ).toMatchObject({ ok: false, reason: 'invalid-input', path: '.fromIso' });
      expect(
        deriveWorkOrderingMetricsReport(
          metricsInput({ toIso: '2026-12-08' }),
          isProxy,
        ),
      ).toMatchObject({ ok: false, reason: 'invalid-input', path: '.toIso' });
    });
  });

  it('computes merges per day, guard rails, pin overrides, and phase3Gate eligibility against baseline', () => {
    const report = deriveWorkOrderingMetricsReport(
      metricsInput({
        journalEntries: [
          comparisonEntry(),
          { kind: 'pin-change', recordId: 'pin-1', recordedAtIso: '2026-12-03T00:00:00.000Z' },
          { kind: 'start-attribution', recordId: 'attr-1', recordedAtIso: '2026-12-03T00:00:00.000Z', basis: 'pinned' },
          { kind: 'start-attribution', recordId: 'attr-2', recordedAtIso: '2026-12-03T00:00:00.000Z', basis: 'computed' },
        ],
        runs: [
          metricRun({ runId: 'run-1', workOrderId: 'wo-a', terminalState: 'merged', endedAtIso: '2026-12-02T06:00:00.000Z', parkCount: 1, fixRounds: 1 }),
          metricRun({ runId: 'run-2', workOrderId: 'wo-b', terminalState: 'stopped', endedAtIso: '2026-12-03T06:00:00.000Z' }),
          metricRun({ runId: 'run-3', workOrderId: 'wo-c', terminalState: null, endedAtIso: null, createdAtIso: '2026-12-04T00:00:00.000Z' }),
          metricRun({ runId: 'run-4', workOrderId: 'wo-d', terminalState: 'merged', endedAtIso: '2026-11-25T06:00:00.000Z', createdAtIso: '2026-11-25T00:00:00.000Z' }),
          metricRun({ runId: 'run-5', workOrderId: 'wo-e', terminalState: 'merged', endedAtIso: '2026-11-26T06:00:00.000Z', createdAtIso: '2026-11-26T00:00:00.000Z' }),
          metricRun({ runId: 'run-6', workOrderId: 'wo-f', terminalState: 'stopped', endedAtIso: '2026-11-27T06:00:00.000Z', createdAtIso: '2026-11-27T00:00:00.000Z' }),
          metricRun({ runId: 'run-7', workOrderId: 'wo-g', terminalState: 'stopped', endedAtIso: '2026-11-28T06:00:00.000Z', createdAtIso: '2026-11-28T00:00:00.000Z' }),
        ],
        replayedIdleEstimates: [{ comparisonId: 'cmp-1', replayedIdleSlotMinutes: 30 }],
      }),
      isProxy,
    );
    expect(report).toMatchObject({
      ok: true,
      report: {
        projectId: 'proj-1',
        incomplete: false,
        unknownTerms: [],
        primary: {
          mergedCount: 1,
          mergesPerDay: 1 / 7,
          baselineMergedCount: 2,
          baselineMergesPerDay: 2 / 7,
          deltaMergesPerDay: -1 / 7,
          windowDays: 7,
          baselineDays: 7,
        },
        idleSlots: {
          actualIdleSlotMinutes: 60,
          replayedIdleSlotMinutes: 30,
          comparisonCount: 1,
          measuredIdleCount: 1,
          unknownIdleCount: 0,
        },
        agreement: {
          inWave1Count: 3,
          totalStartedCount: 4,
          agreementRate: 0.75,
          comparisonCount: 1,
        },
        guardRails: {
          laneCount: 3,
          parkRate: 1 / 3,
          baselineParkRate: 0,
          fixRoundsPerLane: 1 / 3,
          baselineFixRoundsPerLane: 0,
          overlapWaitsPerLane: 0,
          baselineOverlapWaitsPerLane: 0,
          anyWorse: true,
        },
        pinOverrides: {
          pinChangesCount: 1,
          startAttributionsTotal: 2,
          startAttributionsPinned: 1,
          startAttributionsComputed: 1,
        },
        phase3Gate: {
          eligible: false,
          reasons: ['guard-rail-park-rate-worse', 'guard-rail-fix-rounds-worse'],
        },
      },
    });

    // The same shape with equal guard rails and a full agreement opens the gate.
    const eligible = deriveWorkOrderingMetricsReport(
      metricsInput({
        journalEntries: [comparisonEntry({ inWave1Count: 4, totalStartedCount: 4 })],
        runs: [
          metricRun({ runId: 'run-1', terminalState: 'merged', endedAtIso: '2026-12-02T06:00:00.000Z' }),
          metricRun({ runId: 'run-2', workOrderId: 'wo-b', terminalState: 'merged', endedAtIso: '2026-12-03T06:00:00.000Z' }),
          metricRun({ runId: 'run-4', workOrderId: 'wo-d', terminalState: 'merged', endedAtIso: '2026-11-25T06:00:00.000Z', createdAtIso: '2026-11-25T00:00:00.000Z' }),
          metricRun({ runId: 'run-5', workOrderId: 'wo-e', terminalState: 'merged', endedAtIso: '2026-11-26T06:00:00.000Z', createdAtIso: '2026-11-26T00:00:00.000Z' }),
        ],
        replayedIdleEstimates: [{ comparisonId: 'cmp-1', replayedIdleSlotMinutes: 30 }],
      }),
      isProxy,
    );
    expect(eligible).toMatchObject({
      ok: true,
      report: {
        incomplete: false,
        agreement: { agreementRate: 1 },
        guardRails: { anyWorse: false },
        phase3Gate: { eligible: true, reasons: [] },
      },
    });

    // A window shorter than the shadow threshold does not open the gate.
    const shortWindow = deriveWorkOrderingMetricsReport(
      metricsInput({
        fromIso: '2026-12-01T00:00:00.000Z',
        toIso: '2026-12-03T00:00:00.000Z',
        baselineFromIso: '2026-11-29T00:00:00.000Z',
        baselineToIso: '2026-12-01T00:00:00.000Z',
        journalEntries: [comparisonEntry({ inWave1Count: 4, totalStartedCount: 4 })],
        runs: [
          metricRun({ runId: 'run-1', terminalState: 'merged', endedAtIso: '2026-12-02T06:00:00.000Z' }),
          metricRun({ runId: 'run-4', workOrderId: 'wo-d', terminalState: 'merged', endedAtIso: '2026-11-30T06:00:00.000Z', createdAtIso: '2026-11-30T00:00:00.000Z' }),
        ],
        replayedIdleEstimates: [{ comparisonId: 'cmp-1', replayedIdleSlotMinutes: 30 }],
      }),
      isProxy,
    );
    expect(shortWindow).toMatchObject({
      ok: true,
      report: { phase3Gate: { eligible: false, reasons: ['shadow-window-too-short'] } },
    });

    expect(DEFAULT_ORDERING_GATE_THRESHOLDS.minShadowDays).toBe(7);
    expect(DEFAULT_ORDERING_GATE_THRESHOLDS.minAgreementRate).toBe(0.7);
  });

  it('marks metrics incomplete and keeps phase3Gate eligible null when any source is not-read', () => {
    const withoutJournal = deriveWorkOrderingMetricsReport(
      metricsInput({
        sources: {
          journal: 'not-read',
          runs: 'read',
          runJournal: 'read',
          workOrders: 'read',
          traces: 'read',
        },
        journalEntries: [comparisonEntry()],
        runs: [metricRun()],
        replayedIdleEstimates: [{ comparisonId: 'cmp-1', replayedIdleSlotMinutes: 30 }],
      }),
      isProxy,
    );
    expect(withoutJournal).toMatchObject({
      ok: true,
      report: {
        incomplete: true,
        unknownTerms: ['source-not-read:journal'],
        primary: { mergedCount: 1 },
        idleSlots: {
          actualIdleSlotMinutes: null,
          replayedIdleSlotMinutes: null,
          comparisonCount: null,
          measuredIdleCount: null,
          unknownIdleCount: null,
        },
        agreement: {
          inWave1Count: null,
          totalStartedCount: null,
          agreementRate: null,
          comparisonCount: null,
        },
        pinOverrides: {
          pinChangesCount: null,
          startAttributionsTotal: null,
          startAttributionsPinned: null,
          startAttributionsComputed: null,
        },
        phase3Gate: { eligible: null, reasons: [] },
      },
    });

    const withoutTraces = deriveWorkOrderingMetricsReport(
      metricsInput({
        sources: {
          journal: 'read',
          runs: 'read',
          runJournal: 'read',
          workOrders: 'read',
          traces: 'not-read',
        },
        journalEntries: [comparisonEntry()],
        runs: [metricRun()],
        replayedIdleEstimates: [{ comparisonId: 'cmp-1', replayedIdleSlotMinutes: 30 }],
      }),
      isProxy,
    );
    expect(withoutTraces).toMatchObject({
      ok: true,
      report: {
        incomplete: true,
        unknownTerms: ['source-not-read:traces'],
        primary: { mergedCount: 1 },
        guardRails: {
          laneCount: null,
          parkRate: null,
          baselineParkRate: null,
          fixRoundsPerLane: null,
          baselineFixRoundsPerLane: null,
          overlapWaitsPerLane: null,
          baselineOverlapWaitsPerLane: null,
          anyWorse: null,
        },
        phase3Gate: { eligible: null },
      },
    });

    const withoutRuns = deriveWorkOrderingMetricsReport(
      metricsInput({
        sources: {
          journal: 'read',
          runs: 'not-read',
          runJournal: 'read',
          workOrders: 'read',
          traces: 'read',
        },
        journalEntries: [comparisonEntry()],
        runs: [metricRun()],
        replayedIdleEstimates: [{ comparisonId: 'cmp-1', replayedIdleSlotMinutes: 30 }],
      }),
      isProxy,
    );
    expect(withoutRuns).toMatchObject({
      ok: true,
      report: {
        incomplete: true,
        unknownTerms: ['source-not-read:runs'],
        primary: {
          mergedCount: null,
          mergesPerDay: null,
          baselineMergedCount: null,
          baselineMergesPerDay: null,
          deltaMergesPerDay: null,
          windowDays: 7,
          baselineDays: 7,
        },
        guardRails: { anyWorse: null },
        phase3Gate: { eligible: null },
      },
    });
  });
  describe('unknown parts never count as fulfilled', () => {
    const goodRuns = (): Record<string, unknown>[] => [
      metricRun({ runId: 'run-1', workOrderId: 'wo-a' }),
      metricRun({
        runId: 'run-2',
        workOrderId: 'wo-b',
        createdAtIso: '2026-11-25T00:00:00.000Z',
        endedAtIso: '2026-11-25T06:00:00.000Z',
      }),
    ];
    const goodInput = (overrides: Record<string, unknown> = {}): Record<string, unknown> =>
      metricsInput({
        journalEntries: [comparisonEntry({ idleSlotMinutes: 60 })],
        runs: goodRuns(),
        replayedIdleEstimates: [{ comparisonId: 'cmp-1', replayedIdleSlotMinutes: 30 }],
        ...overrides,
      });

    it('the control input is eligible, so the unknown cases below prove a refusal', () => {
      expect(deriveWorkOrderingMetricsReport(goodInput(), isProxy)).toMatchObject({
        ok: true,
        report: { phase3Gate: { eligible: true } },
      });
    });

    it('keeps phase3Gate eligible null when one comparison has an unknown idle total', () => {
      const result = deriveWorkOrderingMetricsReport(
        goodInput({
          journalEntries: [
            comparisonEntry({ idleSlotMinutes: 60 }),
            comparisonEntry({ recordId: 'cmp-2', idleSlotMinutes: null }),
          ],
        }),
        isProxy,
      );
      expect(result).toMatchObject({
        ok: true,
        report: { idleSlots: { measuredIdleCount: 1, unknownIdleCount: 1 }, phase3Gate: { eligible: null } },
      });
    });

    it('keeps the replayed total null when a measured comparison has no replay estimate', () => {
      const result = deriveWorkOrderingMetricsReport(
        goodInput({
          journalEntries: [comparisonEntry(), comparisonEntry({ recordId: 'cmp-2' })],
        }),
        isProxy,
      );
      expect(result).toMatchObject({
        ok: true,
        report: { idleSlots: { replayedIdleSlotMinutes: null }, phase3Gate: { eligible: null } },
      });
    });

    it('refuses a comparison entry with more wave-1 starts than total starts', () => {
      expect(
        deriveWorkOrderingMetricsReport(
          goodInput({ journalEntries: [comparisonEntry({ inWave1Count: 2, totalStartedCount: 1 })] }),
          isProxy,
        ),
      ).toMatchObject({ ok: false, reason: 'invalid-input', path: 'journalEntries[0].inWave1Count' });
    });

    it('refuses finite inputs just beyond the caps and accepts them at the caps, so no derived value can overflow', () => {
      const observation = (durationMinutes: number): Record<string, unknown> =>
        comparisonInput({ idleObservations: [{ durationMinutes, freeSlots: 5, readyAdmissibleCount: 1 }] });
      expect(deriveWorkOrderingComparison(observation(10_000_000), isProxy)).toMatchObject({ ok: true });
      expect(deriveWorkOrderingComparison(observation(10_000_001), isProxy)).toMatchObject({
        ok: false,
        reason: 'invalid-input',
      });
      expect(deriveWorkOrderingComparison(observation(1e300), isProxy)).toMatchObject({ ok: false });
      expect(
        deriveWorkOrderingMetricsReport(
          goodInput({ journalEntries: [comparisonEntry({ idleSlotMinutes: 10_000_001 })] }),
          isProxy,
        ),
      ).toMatchObject({ ok: false, reason: 'invalid-input' });
      expect(
        deriveWorkOrderingMetricsReport(
          goodInput({ journalEntries: [comparisonEntry({ inWave1Count: 1, totalStartedCount: 1_000_001 })] }),
          isProxy,
        ),
      ).toMatchObject({ ok: false, reason: 'invalid-input' });

      // Every count is accepted exactly at the cap and refused one above it.
      const cap = 1_000_000;
      const ok = { ok: true };
      const bad = { ok: false, reason: 'invalid-input' };
      const entry = (overrides: Record<string, unknown>): unknown =>
        deriveWorkOrderingMetricsReport(goodInput({ journalEntries: [comparisonEntry(overrides)] }), isProxy);
      expect(entry({ inWave1Count: cap, totalStartedCount: cap })).toMatchObject(ok);
      expect(entry({ inWave1Count: 1, totalStartedCount: cap })).toMatchObject(ok);
      expect(entry({ inWave1Count: cap + 1, totalStartedCount: cap + 1 })).toMatchObject(bad);
      const runCounts = (key: string, value: number): unknown =>
        deriveWorkOrderingMetricsReport(goodInput({ runs: [metricRun({ [key]: value })] }), isProxy);
      for (const key of ['parkCount', 'fixRounds', 'overlapWaits']) {
        expect(runCounts(key, cap)).toMatchObject(ok);
        expect(runCounts(key, cap + 1)).toMatchObject(bad);
      }
      const slots = (key: string, value: number): unknown =>
        deriveWorkOrderingComparison(
          comparisonInput({
            idleObservations: [{ durationMinutes: 1, freeSlots: 1, readyAdmissibleCount: 1, [key]: value }],
          }),
          isProxy,
        );
      for (const key of ['freeSlots', 'readyAdmissibleCount']) {
        expect(slots(key, cap)).toMatchObject(ok);
        expect(slots(key, cap + 1)).toMatchObject(bad);
      }
    });

    it('refuses duplicate replay estimate ids', () => {
      expect(
        deriveWorkOrderingMetricsReport(
          goodInput({
            replayedIdleEstimates: [
              { comparisonId: 'cmp-1', replayedIdleSlotMinutes: 30 },
              { comparisonId: 'cmp-1', replayedIdleSlotMinutes: 5 },
            ],
          }),
          isProxy,
        ),
      ).toMatchObject({ ok: false, reason: 'invalid-input', path: 'replayedIdleEstimates[1].comparisonId' });
    });

    it('comparison idle totals are null for absent, null and empty observations and numbers only for a complete list', () => {
      const idle = (idleObservations: unknown): unknown =>
        deriveWorkOrderingComparison(
          comparisonInput(idleObservations === undefined ? {} : { idleObservations }),
          isProxy,
        );
      const unknown = { ok: true, comparison: { idleSlotMinutes: null }, replayedIdleSlotMinutes: null };
      expect(idle(undefined)).toMatchObject(unknown);
      expect(idle(null)).toMatchObject(unknown);
      expect(idle([])).toMatchObject(unknown);
      expect(idle([{ durationMinutes: 10, freeSlots: 2, readyAdmissibleCount: 1 }])).toMatchObject({
        ok: true,
        comparison: { idleSlotMinutes: 20 },
        replayedIdleSlotMinutes: expect.any(Number),
      });
    });

    it('every report aggregate reads missing, null, empty and partly unknown inputs as unknown, never measured or fulfilled', () => {
      const run = (id: string, createdAtIso: string): Record<string, unknown> =>
        metricRun({ runId: id, workOrderId: `wo-${id}`, createdAtIso, endedAtIso: createdAtIso });
      const windowRun = run('w', '2026-12-02T00:00:00.000Z');
      const baselineRun = run('b', '2026-11-25T00:00:00.000Z');
      const estimate = (comparisonId: string): Record<string, unknown> => ({
        comparisonId,
        replayedIdleSlotMinutes: 30,
      });
      const cases: {
        readonly name: string;
        readonly overrides: Record<string, unknown>;
        readonly expected: Record<string, unknown>;
      }[] = [
        { name: 'no journal entries', overrides: { journalEntries: [] }, expected: {
          idleSlots: { actualIdleSlotMinutes: null, replayedIdleSlotMinutes: null },
          agreement: { agreementRate: null } } },
        { name: 'comparison with null idle total', overrides: { journalEntries: [comparisonEntry({ idleSlotMinutes: null })] }, expected: {
          idleSlots: { actualIdleSlotMinutes: null, replayedIdleSlotMinutes: null, measuredIdleCount: 0 } } },
        { name: 'comparison with zero starts', overrides: { journalEntries: [comparisonEntry({ inWave1Count: 0, totalStartedCount: 0 })] }, expected: {
          agreement: { agreementRate: null } } },
        { name: 'no replay estimates', overrides: { replayedIdleEstimates: [] }, expected: {
          idleSlots: { replayedIdleSlotMinutes: null } } },
        { name: 'replay estimates absent', overrides: { replayedIdleEstimates: undefined }, expected: {
          idleSlots: { replayedIdleSlotMinutes: null } } },
        { name: 'replay estimate for only one measured comparison', overrides: {
          journalEntries: [comparisonEntry(), comparisonEntry({ recordId: 'cmp-2' })],
          replayedIdleEstimates: [estimate('cmp-1')] }, expected: {
          idleSlots: { actualIdleSlotMinutes: 120, replayedIdleSlotMinutes: null } } },
        { name: 'one measured and one unknown idle comparison', overrides: {
          journalEntries: [comparisonEntry(), comparisonEntry({ recordId: 'cmp-2', idleSlotMinutes: null })] }, expected: {
          idleSlots: { unknownIdleCount: 1 } } },
        { name: 'no runs at all', overrides: { runs: [] }, expected: {
          guardRails: { laneCount: 0, parkRate: null, fixRoundsPerLane: null, overlapWaitsPerLane: null, anyWorse: null } } },
        { name: 'no baseline runs', overrides: { runs: [windowRun] }, expected: {
          guardRails: { baselineParkRate: null, baselineFixRoundsPerLane: null, baselineOverlapWaitsPerLane: null, anyWorse: null } } },
        { name: 'no window runs', overrides: { runs: [baselineRun] }, expected: {
          guardRails: { laneCount: 0, parkRate: null, anyWorse: null } } },
        { name: 'a source not read', overrides: { sources: { journal: 'read', runs: 'read', runJournal: 'read', workOrders: 'read', traces: 'not-read' } }, expected: {
          incomplete: true, guardRails: { anyWorse: null } } },
      ];
      for (const row of cases) {
        const input = goodInput({ runs: [windowRun, baselineRun], ...row.overrides });
        for (const key of Object.keys(input)) {
          if (input[key] === undefined) {
            delete input[key];
          }
        }
        const result = deriveWorkOrderingMetricsReport(input, isProxy);
        expect(result, row.name).toMatchObject({
          ok: true,
          report: { ...row.expected, phase3Gate: { eligible: null } },
        });
      }
      // The complete row is the only one that decides, so the table is not vacuous.
      expect(deriveWorkOrderingMetricsReport(goodInput(), isProxy)).toMatchObject({
        ok: true,
        report: { phase3Gate: { eligible: true } },
      });
    });

    it('refuses a duplicate id in every list that carries one and counts the count-once lists once', () => {
      const refused = (input: unknown, path: string): void => {
        expect(deriveWorkOrderingMetricsReport(input, isProxy)).toMatchObject({
          ok: false,
          reason: 'invalid-input',
          path,
        });
      };
      // Journal entries: one comparison twice would add its replay estimate twice.
      refused(
        goodInput({ journalEntries: [comparisonEntry(), comparisonEntry()] }),
        'journalEntries[1].recordId',
      );
      // Pin changes and start attributions are journal entries too.
      const pin = { kind: 'pin-change', recordId: 'pin-1', recordedAtIso: '2026-12-03T00:00:00.000Z' };
      refused(goodInput({ journalEntries: [comparisonEntry(), pin, pin] }), 'journalEntries[2].recordId');
      // Replay estimates.
      refused(
        goodInput({
          replayedIdleEstimates: [
            { comparisonId: 'cmp-1', replayedIdleSlotMinutes: 30 },
            { comparisonId: 'cmp-1', replayedIdleSlotMinutes: 30 },
          ],
        }),
        'replayedIdleEstimates[1].comparisonId',
      );
      // Runs.
      refused(
        goodInput({ runs: [metricRun({ runId: 'run-1' }), metricRun({ runId: 'run-1', workOrderId: 'wo-b' })] }),
        'runs[1].runId',
      );
      // Starts and wave-1 work orders are counted once, as the brief says.
      const counted = deriveWorkOrderingComparison(
        comparisonInput({
          suggestion: {
            ...suggestion(),
            waves: [
              { workOrderId: 'wo-a', wave: 1, position: 1 },
              { workOrderId: 'wo-a', wave: 1, position: 2 },
            ],
          },
          starts: [
            { workOrderId: 'wo-a', startedAtIso: '2026-12-02T00:00:00.000Z' },
            { workOrderId: 'wo-a', startedAtIso: '2026-12-02T01:00:00.000Z' },
          ],
        }),
        isProxy,
      );
      expect(counted).toMatchObject({
        ok: true,
        comparison: { startedWorkOrderIds: ['wo-a'], inWave1Count: 1, totalStartedCount: 1 },
        agreementRate: 1,
      });
    });

    it('report pin overrides and primary totals read an unreadable journal or runs source as unknown and count a read one', () => {
      const notRead = (source: string): Record<string, unknown> => ({
        sources: { journal: 'read', runs: 'read', runJournal: 'read', workOrders: 'read', traces: 'read', [source]: 'not-read' },
      });
      const journalOff = deriveWorkOrderingMetricsReport(goodInput(notRead('journal')), isProxy);
      expect(journalOff).toMatchObject({
        ok: true,
        report: {
          pinOverrides: {
            pinChangesCount: null,
            startAttributionsTotal: null,
            startAttributionsPinned: null,
            startAttributionsComputed: null,
          },
          phase3Gate: { eligible: null },
        },
      });
      for (const source of ['runs', 'runJournal', 'workOrders']) {
        expect(deriveWorkOrderingMetricsReport(goodInput(notRead(source)), isProxy), source).toMatchObject({
          ok: true,
          report: {
            primary: { mergedCount: null, mergesPerDay: null, baselineMergesPerDay: null, deltaMergesPerDay: null },
            phase3Gate: { eligible: null },
          },
        });
      }
      // A read source with nothing in it is a real zero, as the brief says.
      expect(deriveWorkOrderingMetricsReport(goodInput({ journalEntries: [comparisonEntry()] }), isProxy)).toMatchObject({
        ok: true,
        report: {
          pinOverrides: { pinChangesCount: 0, startAttributionsTotal: 0 },
          primary: { mergedCount: 1, baselineMergedCount: 1 },
        },
      });
    });

    it('accepts two runs with different run ids and the same work order id (a retry) and counts both', () => {
      const result = deriveWorkOrderingMetricsReport(
        goodInput({
          runs: [
            metricRun({ runId: 'run-1', workOrderId: 'wo-a', terminalState: 'stopped', parkCount: 1 }),
            metricRun({
              runId: 'run-2',
              workOrderId: 'wo-a',
              createdAtIso: '2026-12-03T00:00:00.000Z',
              endedAtIso: '2026-12-03T06:00:00.000Z',
              terminalState: 'merged',
              fixRounds: 1,
            }),
          ],
        }),
        isProxy,
      );
      expect(result).toMatchObject({
        ok: true,
        report: {
          primary: { mergedCount: 1, mergesPerDay: 1 / 7, baselineMergedCount: 0 },
          guardRails: { laneCount: 2, parkRate: 0.5, fixRoundsPerLane: 0.5, baselineParkRate: null, anyWorse: null },
        },
      });
    });

    it('accepts suggestion wave and position at the cap and refuses one above it', () => {
      const withWave = (wave: number, position: number): unknown =>
        deriveWorkOrderingComparison(
          comparisonInput({
            suggestion: { ...suggestion(), waves: [{ workOrderId: 'wo-a', wave, position }] },
          }),
          isProxy,
        );
      expect(withWave(1_000_000, 1_000_000)).toMatchObject({ ok: true });
      expect(withWave(1_000_001, 1)).toMatchObject({ ok: false, reason: 'invalid-input' });
      expect(withWave(1, 1_000_001)).toMatchObject({ ok: false, reason: 'invalid-input' });
    });

    it('counts duplicate wave-1 work order ids once', () => {
      const result = deriveWorkOrderingComparison(
        comparisonInput({
          suggestion: {
            ...suggestion(),
            waves: [
              { workOrderId: 'wo-a', wave: 1, position: 1 },
              { workOrderId: 'wo-a', wave: 1, position: 2 },
            ],
          },
          idleObservations: [{ durationMinutes: 10, freeSlots: 2, readyAdmissibleCount: 1 }],
        }),
        isProxy,
      );
      // One unique wave-1 unit takes one of the two free slots: 1 * 10 minutes remain.
      expect(result).toMatchObject({ ok: true, replayedIdleSlotMinutes: 10 });
    });
  });
});
