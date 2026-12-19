import { types } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  aggregateLaneHistoryRates,
  aggregatePassTimings,
  DEFAULT_ORDERING_THROTTLE_POLICY,
  evaluateOrderingThrottle,
  expectedMinutesForUnit,
  MAX_PASS_TIMING_RECORDS,
  MAX_RATE_LANES,
  MAX_THROTTLE_CANDIDATES,
} from '../work-ordering-rates.js';

const isProxy = types.isProxy;

interface LaneSpec {
  readonly laneId: string;
  readonly tier: number;
  readonly attempts: readonly unknown[];
  readonly receipts?: readonly unknown[];
  readonly ownedPaths?: readonly string[];
  readonly packages?: readonly string[];
  readonly parkCount?: number | null;
  readonly parkDelayMinutes?: readonly number[] | null;
}

function lane(spec: LaneSpec): Record<string, unknown> {
  return {
    laneId: spec.laneId,
    tier: spec.tier,
    ownedPaths: spec.ownedPaths ?? [],
    packages: spec.packages ?? [],
    attempts: spec.attempts,
    receipts: spec.receipts ?? [],
    ...(spec.parkCount === undefined ? {} : { parkCount: spec.parkCount }),
    ...(spec.parkDelayMinutes === undefined ? {} : { parkDelayMinutes: spec.parkDelayMinutes }),
  };
}

function attempt(
  id: string,
  kind: 'initial' | 'fix',
  runnerMinutes: number | null,
  createdAtIso: string,
): Record<string, unknown> {
  return {
    id,
    kind,
    fixNumber: kind === 'fix' ? 1 : 0,
    priorAttemptId: kind === 'fix' ? 'initial-attempt' : null,
    state: 'collected',
    createdAtIso,
    stopReason: 'none',
    usage: {
      source: 'opencode-db',
      costUsd: 1,
      steps: 1,
      tokensInput: 100,
      tokensOutput: 100,
      runnerMinutes,
    },
  };
}

const PASS_PHASES = [
  'decide',
  'gate-poll',
  'diff-check',
  'pr-ops',
  'collect',
  'remote-probe',
] as const;

function passTiming(
  durationMs: number,
  phaseMilliseconds: Partial<Record<(typeof PASS_PHASES)[number], number>> = {},
): Record<string, unknown> {
  return {
    durationMs,
    phases: PASS_PHASES.map((phase) => ({
      phase,
      ms: phaseMilliseconds[phase] ?? 0,
      remoteCalls: 0,
    })),
  };
}

function expectRefusal(result: unknown, reason: string, path: string | null): void {
  expect(result).toMatchObject({ ok: false, reason, path });
}

describe('work-ordering rates', () => {
  it('aggregates lane-time median, fix-round rate, park rate, median park delay, and expected minutes per tier and per package', () => {
    const result = aggregateLaneHistoryRates(
      {
        lanes: [
          lane({
            laneId: 'lane-a',
            tier: 0,
            attempts: [
              attempt('initial-a', 'initial', 10, '2026-01-01T00:00:00.000Z'),
              attempt('fix-a', 'fix', 5, '2026-01-01T00:01:00.000Z'),
            ],
            ownedPaths: ['packages/work-execution/src'],
            packages: ['packages/work-execution'],
            parkCount: 1,
            parkDelayMinutes: [4, 6],
          }),
          lane({
            laneId: 'lane-b',
            tier: 0,
            attempts: [attempt('initial-b', 'initial', 20, '2026-01-02T00:00:00.000Z')],
            ownedPaths: ['packages/work-execution/src'],
            packages: ['packages/work-execution'],
            parkCount: 0,
          }),
        ],
      },
      isProxy,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error('expected lane rates');
    }
    expect(result.byTier[0]).toMatchObject({
      laneCount: 2,
      measuredDurationCount: 2,
      laneTimeMedianMinutes: 17.5,
      fixRoundRate: 0.5,
      parkRateKnown: true,
      parkRate: 0.5,
      medianParkDelayMinutes: 5,
      expectedMinutes: 28.75,
    });
    expect(result.byPackage['packages/work-execution']).toMatchObject({
      laneCount: 2,
      measuredDurationCount: 2,
      laneTimeMedianMinutes: 17.5,
      fixRoundRate: 0.5,
      parkRateKnown: true,
      parkRate: 0.5,
      medianParkDelayMinutes: 5,
      expectedMinutes: 28.75,
    });
    expect(expectedMinutesForUnit(result, { tier: 0, packages: ['packages/work-execution'] }, isProxy)).toEqual({
      expectedMinutes: 28.75,
      known: true,
      tier: 0,
      packageKeys: ['packages/work-execution'],
      unknownTerms: [],
    });
  });

  it('keeps the measured lane-time median when a bucket mixes measured and unmeasured lanes', () => {
    const result = aggregateLaneHistoryRates(
      {
        lanes: [
          lane({
            laneId: 'measured-lane',
            tier: 0,
            attempts: [attempt('measured-attempt', 'initial', 10, '2026-01-01T00:00:00.000Z')],
            ownedPaths: ['packages/work-execution/src'],
            packages: ['packages/work-execution'],
            parkCount: 0,
          }),
          lane({
            laneId: 'unmeasured-lane',
            tier: 0,
            attempts: [attempt('unmeasured-attempt', 'initial', null, '2026-01-02T00:00:00.000Z')],
            ownedPaths: ['packages/work-execution/src'],
            packages: ['packages/work-execution'],
            parkCount: 0,
          }),
        ],
      },
      isProxy,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error('expected lane rates');
    }
    expect(result.byTier[0]).toMatchObject({
      laneCount: 2,
      measuredDurationCount: 1,
      laneTimeMedianMinutes: 10,
      fixRoundRate: 0,
      parkRateKnown: true,
      parkRate: 0,
      medianParkDelayMinutes: 0,
      expectedMinutes: 10,
    });
    expect(result.byTier[0].unknownTerms).not.toContain('tier-lane-time-unknown:0');
    expect(result.byPackage['packages/work-execution']).toMatchObject({
      laneCount: 2,
      measuredDurationCount: 1,
      laneTimeMedianMinutes: 10,
      expectedMinutes: 10,
    });
    expect(expectedMinutesForUnit(result, { tier: 0, packages: ['packages/work-execution'] }, isProxy)).toMatchObject({
      expectedMinutes: 10,
      known: true,
      unknownTerms: [],
    });
  });

  it('keeps an unmeasured lane duration, missing tier history, or missing park delay as unknown rather than zero', () => {
    const result = aggregateLaneHistoryRates(
      {
        lanes: [
          lane({
            laneId: 'unmeasured',
            tier: 0,
            attempts: [attempt('unmeasured-attempt', 'initial', null, '2026-01-01T00:00:00.000Z')],
            parkCount: 0,
          }),
          lane({
            laneId: 'parked-without-delay',
            tier: 1,
            attempts: [attempt('measured-attempt', 'initial', 12, '2026-01-02T00:00:00.000Z')],
            parkCount: 1,
          }),
        ],
      },
      isProxy,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error('expected lane rates');
    }
    expect(result.byTier[0]).toMatchObject({
      laneCount: 1,
      measuredDurationCount: 0,
      laneTimeMedianMinutes: null,
      expectedMinutes: null,
    });
    expect(result.byTier[0].unknownTerms).toContain('tier-lane-time-unknown:0');
    expect(result.byTier[1]).toMatchObject({
      laneCount: 1,
      measuredDurationCount: 1,
      laneTimeMedianMinutes: 12,
      parkRateKnown: true,
      parkRate: 1,
      medianParkDelayMinutes: null,
      expectedMinutes: null,
    });
    expect(result.byTier[1].unknownTerms).toContain('tier-park-delay-unknown:1');
    expect(result.byTier[2]).toMatchObject({
      laneCount: 0,
      laneTimeMedianMinutes: null,
      fixRoundRate: null,
      parkRate: null,
      medianParkDelayMinutes: null,
      expectedMinutes: null,
    });
    expect(result.byTier[2].unknownTerms).toContain('tier-history-missing:2');
  });

  it('marks affected rate terms unknown and names source-not-read when a source reading is not-read', () => {
    const result = aggregateLaneHistoryRates(
      {
        lanes: [
          lane({
            laneId: 'lane-a',
            tier: 0,
            attempts: [attempt('attempt-a', 'initial', 10, '2026-01-01T00:00:00.000Z')],
            parkCount: 0,
          }),
        ],
        sources: [{ source: 'lane-history', status: 'not-read', reason: 'store unavailable' }],
      },
      isProxy,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error('expected lane rates');
    }
    expect(result.sourcesKnown).toBe(false);
    expect(result.unknownTerms).toContain('source-not-read:lane-history');
    expect(result.byTier[0].expectedMinutes).toBeNull();
    expect(result.byTier[0].unknownTerms).toContain('source-not-read:lane-history');
    expect(expectedMinutesForUnit(result, { tier: 0 }, isProxy)).toMatchObject({
      expectedMinutes: null,
      known: false,
      unknownTerms: ['source-not-read:lane-history'],
    });
  });

  it('computes median slowestPhase and total pass duration over the recent pass-timing window', () => {
    const result = aggregatePassTimings(
      {
        timings: [
          passTiming(999, { collect: 999 }),
          passTiming(100, { 'gate-poll': 80 }),
          passTiming(200, { 'diff-check': 120 }),
          passTiming(300, { 'diff-check': 140 }),
        ],
        windowSize: 3,
      },
      isProxy,
    );

    expect(result).toMatchObject({
      ok: true,
      status: 'measured',
      medianDurationMs: 200,
      medianSlowestPhaseMs: 120,
      medianSlowestPhaseSeconds: 0.12,
      dominantSlowestPhase: 'diff-check',
      unknownTerms: [],
    });
  });

  it('reports pass timing as unknown when the window is empty, untimed, or holds an unreadable timing', () => {
    const empty = aggregatePassTimings({ timings: [] }, isProxy);
    expect(empty).toMatchObject({
      ok: true,
      status: 'unknown',
      medianDurationMs: null,
      medianSlowestPhaseMs: null,
      medianSlowestPhaseSeconds: null,
      dominantSlowestPhase: null,
      unknownTerms: ['pass-timing-empty'],
    });

    const untimed = aggregatePassTimings({ timings: [null] }, isProxy);
    expect(untimed).toMatchObject({
      ok: true,
      status: 'unknown',
      medianDurationMs: null,
      medianSlowestPhaseMs: null,
      unknownTerms: ['pass-timing-missing'],
    });

    const unreadable = aggregatePassTimings({ timings: [{ durationMs: 'not-a-number' }] }, isProxy);
    expect(unreadable).toMatchObject({
      ok: true,
      status: 'unknown',
      medianDurationMs: null,
      medianSlowestPhaseMs: null,
      unknownTerms: ['pass-timing-unreadable'],
    });
  });

  it('triggers throttle when slowestPhase median exceeds slowPassSeconds or gateQueueDepth meets threshold, capping starts at maxStartsWhenThrottled without exceeding freeSlots', () => {
    const slowPass = evaluateOrderingThrottle(
      {
        freeSlots: 3,
        passTiming: { status: 'measured', medianSlowestPhaseSeconds: 121 },
        gateQueueDepth: 0,
      },
      isProxy,
    );
    expect(slowPass).toMatchObject({
      ok: true,
      throttled: true,
      slowPassTriggered: true,
      gateQueueTriggered: false,
      effectiveSlots: 1,
      reasonCodes: ['throttled-slow-pass'],
    });

    const queued = evaluateOrderingThrottle(
      {
        freeSlots: 2,
        passTiming: { status: 'measured', medianSlowestPhaseSeconds: 10 },
        gateQueueDepth: 5,
      },
      isProxy,
    );
    expect(queued).toMatchObject({
      ok: true,
      throttled: true,
      slowPassTriggered: false,
      gateQueueTriggered: true,
      effectiveSlots: 1,
      reasonCodes: ['throttled-gate-queue'],
    });

    const noCapacity = evaluateOrderingThrottle(
      {
        freeSlots: 0,
        passTiming: { status: 'measured', medianSlowestPhaseSeconds: 1_000 },
        gateQueueDepth: 10,
      },
      isProxy,
    );
    expect(noCapacity).toMatchObject({ effectiveSlots: 0, throttled: true });

    const unknown = evaluateOrderingThrottle(
      {
        freeSlots: 4,
        passTiming: { status: 'unknown' },
        gateQueueDepth: null,
      },
      isProxy,
    );
    expect(unknown).toMatchObject({
      ok: true,
      effectiveSlots: 4,
      passTimeKnown: false,
      gateQueueKnown: false,
      unknownTerms: ['pass-timing-unknown', 'gate-queue-unknown'],
    });
  });

  it('prefers lower-cost candidates when throttled and places unknown-cost candidates after known finite costs', () => {
    const result = evaluateOrderingThrottle(
      {
        freeSlots: 4,
        passTiming: { status: 'measured', medianSlowestPhaseSeconds: 1_000 },
        gateQueueDepth: 0,
        candidates: [
          { id: 'expensive', costMinutes: 20 },
          { id: 'unknown-cost', costMinutes: null },
          { id: 'cheap', costMinutes: 1 },
          { id: 'middle', costMinutes: 5 },
        ],
      },
      isProxy,
    );

    expect(result).toMatchObject({
      ok: true,
      throttled: true,
      effectiveSlots: 1,
      preferLowCost: true,
      selectedCandidateIds: ['cheap'],
    });

    const wider = evaluateOrderingThrottle(
      {
        freeSlots: 4,
        passTiming: { status: 'measured', medianSlowestPhaseSeconds: 1_000 },
        gateQueueDepth: 0,
        policy: { maxStartsWhenThrottled: 3 },
        candidates: [
          { id: 'expensive', costMinutes: 20 },
          { id: 'unknown-cost', costMinutes: null },
          { id: 'cheap', costMinutes: 1 },
          { id: 'middle', costMinutes: 5 },
        ],
      },
      isProxy,
    );
    expect(wider).toMatchObject({
      selectedCandidateIds: ['cheap', 'middle', 'expensive'],
      preferLowCost: true,
    });
  });

  it('reads an ordering unit as untrusted input: null, Proxy, getter, sparse and oversized units are refused without throwing', () => {
    const rates = aggregateLaneHistoryRates({ lanes: [] }, isProxy);
    expect(expectedMinutesForUnit(rates, null as never, isProxy)).toMatchObject({ ok: false });
    expect(expectedMinutesForUnit(rates, undefined as never, isProxy)).toMatchObject({ ok: false });
    expect(expectedMinutesForUnit(rates, { tier: 3 } as never, isProxy)).toEqual({
      ok: false,
      reason: 'invalid-input',
      path: 'tier',
    });
    expect(expectedMinutesForUnit(rates, { tier: -0 } as never, isProxy)).toMatchObject({ ok: false });

    const trapped: string[] = [];
    const proxied = new Proxy(
      { tier: 0 },
      {
        get(target, key) {
          trapped.push(String(key));
          return Reflect.get(target, key);
        },
      },
    );
    expect(expectedMinutesForUnit(rates, proxied as never, isProxy)).toMatchObject({
      ok: false,
      reason: 'hostile-input',
    });
    expect(trapped).toEqual([]);

    let getterRuns = 0;
    const withGetter = { tier: 0 } as Record<string, unknown>;
    Object.defineProperty(withGetter, 'packages', {
      enumerable: true,
      get() {
        getterRuns += 1;
        return [];
      },
    });
    expect(expectedMinutesForUnit(rates, withGetter as never, isProxy)).toMatchObject({ ok: false });
    expect(getterRuns).toBe(0);

    expect(expectedMinutesForUnit(rates, { tier: 0, packages: new Array(4) } as never, isProxy)).toMatchObject({
      ok: false,
    });
    expect(
      expectedMinutesForUnit(rates, { tier: 0, ownedPaths: new Array(1_000_000).fill('a') } as never, isProxy),
    ).toMatchObject({ ok: false, reason: 'input-too-large' });
    expect(expectedMinutesForUnit(rates, { tier: 0, extra: 1 } as never, isProxy)).toMatchObject({ ok: false });
  });

  it('refuses a unit list over its own cap by cause: 257 packages with a getter are hostile, 257 plain are too large', () => {
    const rates = aggregateLaneHistoryRates({ lanes: [] }, isProxy);
    let getterRuns = 0;
    const withGetter: unknown[] = new Array(257);
    Object.defineProperty(withGetter, 0, {
      enumerable: true,
      configurable: true,
      get() {
        getterRuns += 1;
        throw new Error('must not run');
      },
    });
    expectRefusal(
      expectedMinutesForUnit(rates, { tier: 0, packages: withGetter } as never, isProxy),
      'hostile-input',
      'packages[0]',
    );
    expect(getterRuns).toBe(0);
    expectRefusal(
      expectedMinutesForUnit(rates, { tier: 0, packages: new Array(257).fill('packages/a') } as never, isProxy),
      'input-too-large',
      'packages',
    );
    expect(
      expectedMinutesForUnit(rates, { tier: 0, packages: new Array(256).fill('packages/a') } as never, isProxy),
    ).toMatchObject({ known: false });
  });

  it('caps each named list at its own limit: a long sources list is not a long timings or lanes list', () => {
    const sources = (count: number) =>
      Array.from({ length: count }, (_, index) => ({ source: `source-${index}`, status: 'read' }));

    const manySources = aggregatePassTimings(
      { timings: [passTiming(100, { collect: 50 })], sources: sources(65) },
      isProxy,
    );
    expect(manySources).toMatchObject({ ok: true, status: 'measured' });
    expect(
      aggregatePassTimings({ timings: Array.from({ length: 65 }, () => passTiming(100)) }, isProxy),
    ).toMatchObject({ ok: false, reason: 'input-too-large' });

    const manyLaneSources = aggregateLaneHistoryRates({ lanes: [], sources: sources(501) }, isProxy);
    expect(manyLaneSources).toMatchObject({ ok: true });
    const lanes = Array.from({ length: 501 }, (_, index) =>
      lane({ laneId: `lane-${index}`, tier: 0, attempts: [] }),
    );
    expect(aggregateLaneHistoryRates({ lanes }, isProxy)).toMatchObject({
      ok: false,
      reason: 'input-too-large',
    });
  });

  it('refuses null, undefined, wrong primitives, non-finite numbers, and negative zero with invalid-input', () => {
    for (const root of [null, undefined, 'x', 7, true, []]) {
      expectRefusal(aggregateLaneHistoryRates(root, isProxy), 'invalid-input', null);
      expectRefusal(aggregatePassTimings(root, isProxy), 'invalid-input', null);
      expectRefusal(evaluateOrderingThrottle(root, isProxy), 'invalid-input', null);
    }

    expectRefusal(
      aggregateLaneHistoryRates({ lanes: [{ laneId: 'a', tier: '0', attempts: [], receipts: [] }] }, isProxy),
      'invalid-input',
      'lanes[0].tier',
    );
    expectRefusal(
      aggregateLaneHistoryRates({ lanes: [{ laneId: 'a', tier: 0, attempts: [], receipts: [], parkCount: Number.NaN }] }, isProxy),
      'invalid-input',
      'lanes[0].parkCount',
    );
    expectRefusal(
      aggregateLaneHistoryRates({ lanes: [{ laneId: 'a', tier: 0, attempts: [], receipts: [], parkCount: -0 }] }, isProxy),
      'invalid-input',
      'lanes[0].parkCount',
    );
    expectRefusal(aggregatePassTimings({ timings: [], windowSize: 1.5 }, isProxy), 'invalid-input', 'windowSize');
    expectRefusal(
      evaluateOrderingThrottle({ freeSlots: -1, passTiming: null, gateQueueDepth: null }, isProxy),
      'invalid-input',
      'freeSlots',
    );
    expectRefusal(
      evaluateOrderingThrottle(
        {
          freeSlots: 1,
          passTiming: null,
          gateQueueDepth: null,
          policy: { slowPassSeconds: 0 },
        },
        isProxy,
      ),
      'invalid-input',
      'policy.slowPassSeconds',
    );
    expectRefusal(
      evaluateOrderingThrottle(
        {
          freeSlots: 1,
          passTiming: null,
          gateQueueDepth: null,
          candidates: [
            { id: 'duplicate', costMinutes: 1 },
            { id: 'duplicate', costMinutes: 2 },
          ],
        },
        isProxy,
      ),
      'invalid-input',
      'candidates.id',
    );
    expectRefusal(aggregateLaneHistoryRates({ lanes: { length: 0 } }, isProxy), 'invalid-input', 'lanes');
    expectRefusal(
      aggregateLaneHistoryRates(
        {
          lanes: [
            lane({ laneId: 'duplicate', tier: 0, attempts: [] }),
            lane({ laneId: 'duplicate', tier: 0, attempts: [] }),
          ],
        },
        isProxy,
      ),
      'invalid-input',
      'lanes.laneId',
    );
    expectRefusal(
      aggregateLaneHistoryRates(
        { lanes: [lane({ laneId: 'bad\nid', tier: 0, attempts: [] })] },
        isProxy,
      ),
      'invalid-input',
      'lanes[0].laneId',
    );
    expectRefusal(
      aggregateLaneHistoryRates(
        { lanes: [lane({ laneId: 'a', tier: 0, attempts: [], parkCount: Number.POSITIVE_INFINITY })] },
        isProxy,
      ),
      'invalid-input',
      'lanes[0].parkCount',
    );
    expectRefusal(
      aggregateLaneHistoryRates(
        { lanes: [{ laneId: 'a', tier: 0, attempts: {}, receipts: [] }] },
        isProxy,
      ),
      'invalid-input',
      'lanes[0].attempts',
    );
    expectRefusal(
      aggregateLaneHistoryRates(
        {
          lanes: [{
            laneId: 'a',
            tier: 0,
            attempts: [],
            receipts: [],
            parkDelayMinutes: ['slow'],
          }],
        },
        isProxy,
      ),
      'invalid-input',
      'lanes[0].parkDelayMinutes[0]',
    );
    expectRefusal(
      aggregateLaneHistoryRates({ lanes: [], sources: [{ source: 'history', status: 'maybe' }] }, isProxy),
      'invalid-input',
      'sources[0].status',
    );
    expectRefusal(aggregatePassTimings({ timings: 'wrong' }, isProxy), 'invalid-input', 'timings');
    expectRefusal(aggregatePassTimings({ timings: [], windowSize: 0 }, isProxy), 'invalid-input', 'windowSize');
    expectRefusal(aggregatePassTimings({ timings: [], windowSize: 33 }, isProxy), 'invalid-input', 'windowSize');
    expectRefusal(
      evaluateOrderingThrottle(
        { freeSlots: 1, passTiming: { status: 'measured', medianSlowestPhaseSeconds: 'slow' }, gateQueueDepth: null },
        isProxy,
      ),
      'invalid-input',
      'passTiming.medianSlowestPhaseSeconds',
    );
    expectRefusal(
      evaluateOrderingThrottle(
        { freeSlots: 1, passTiming: null, gateQueueDepth: 1.5 },
        isProxy,
      ),
      'invalid-input',
      'gateQueueDepth',
    );
    expectRefusal(
      evaluateOrderingThrottle(
        {
          freeSlots: 1,
          passTiming: null,
          gateQueueDepth: null,
          policy: { maxStartsWhenThrottled: 1.5 },
        },
        isProxy,
      ),
      'invalid-input',
      'policy.maxStartsWhenThrottled',
    );
    expectRefusal(
      evaluateOrderingThrottle(
        {
          freeSlots: 1,
          passTiming: null,
          gateQueueDepth: null,
          policy: { maxStartsWhenThrottled: 65 },
        },
        isProxy,
      ),
      'invalid-input',
      'policy.maxStartsWhenThrottled',
    );
    expectRefusal(
      evaluateOrderingThrottle(
        {
          freeSlots: 1,
          passTiming: null,
          gateQueueDepth: null,
          candidates: [{ id: 'negative', costMinutes: -1 }],
        },
        isProxy,
      ),
      'invalid-input',
      'candidates[0].costMinutes',
    );
    expectRefusal(
      evaluateOrderingThrottle(
        {
          freeSlots: 1,
          passTiming: null,
          gateQueueDepth: null,
          candidates: [{ id: 'bad\nid', costMinutes: 1 }],
        },
        isProxy,
      ),
      'invalid-input',
      'candidates[0].id',
    );
  });

  it('refuses sparse array holes, throwing getters, and Proxy inputs (including revoked and trap-throwing) with hostile-input and zero trap or getter calls', () => {
    const sparseLanes: unknown[] = [];
    sparseLanes[0] = lane({ laneId: 'a', tier: 0, attempts: [] });
    sparseLanes[2] = lane({ laneId: 'c', tier: 0, attempts: [] });
    expectRefusal(aggregateLaneHistoryRates({ lanes: sparseLanes }, isProxy), 'hostile-input', 'lanes[1]');

    const sparseAttempts: unknown[] = [];
    sparseAttempts[0] = attempt('a', 'initial', 1, '2026-01-01T00:00:00.000Z');
    sparseAttempts[2] = attempt('c', 'initial', 1, '2026-01-02T00:00:00.000Z');
    expectRefusal(
      aggregateLaneHistoryRates(
        { lanes: [lane({ laneId: 'a', tier: 0, attempts: sparseAttempts })] },
        isProxy,
      ),
      'hostile-input',
      'lanes[0].attempts[1]',
    );

    const sparseReceipts: unknown[] = [];
    sparseReceipts[0] = { attemptId: 'a', outcome: 'none', review: [] };
    sparseReceipts[2] = { attemptId: 'c', outcome: 'none', review: [] };
    expectRefusal(
      aggregateLaneHistoryRates(
        { lanes: [lane({ laneId: 'a', tier: 0, attempts: [], receipts: sparseReceipts })] },
        isProxy,
      ),
      'hostile-input',
      'lanes[0].receipts[1]',
    );

    const sparseTimings: unknown[] = [];
    sparseTimings[0] = passTiming(10);
    sparseTimings[2] = passTiming(30);
    expectRefusal(aggregatePassTimings({ timings: sparseTimings }, isProxy), 'hostile-input', 'timings[1]');

    const sparseCandidates: unknown[] = [];
    sparseCandidates[0] = { id: 'a', costMinutes: 1 };
    sparseCandidates[2] = { id: 'c', costMinutes: 3 };
    expectRefusal(
      evaluateOrderingThrottle(
        { freeSlots: 1, passTiming: null, gateQueueDepth: null, candidates: sparseCandidates },
        isProxy,
      ),
      'hostile-input',
      'candidates[1]',
    );

    let getterRuns = 0;
    const hostileLane: Record<string, unknown> = { laneId: 'a', tier: 0, attempts: [], receipts: [] };
    Object.defineProperty(hostileLane, 'parkCount', {
      enumerable: true,
      configurable: true,
      get() {
        getterRuns += 1;
        throw new Error('must not run');
      },
    });
    expectRefusal(
      aggregateLaneHistoryRates({ lanes: [hostileLane] }, isProxy),
      'hostile-input',
      'lanes[0].parkCount',
    );
    expect(getterRuns).toBe(0);

    let rootGetterRuns = 0;
    const hostileRoot: Record<string, unknown> = {};
    Object.defineProperty(hostileRoot, 'lanes', {
      enumerable: true,
      configurable: true,
      get() {
        rootGetterRuns += 1;
        throw new Error('must not run');
      },
    });
    expectRefusal(aggregateLaneHistoryRates(hostileRoot, isProxy), 'hostile-input', 'lanes');
    expect(rootGetterRuns).toBe(0);

    let traps = 0;
    const proxy = new Proxy({ lanes: [] }, {
      get() {
        traps += 1;
        throw new Error('must not run');
      },
      ownKeys() {
        traps += 1;
        throw new Error('must not run');
      },
    });
    expectRefusal(aggregateLaneHistoryRates(proxy, isProxy), 'hostile-input', null);
    expect(traps).toBe(0);

    let nestedTraps = 0;
    const nestedProxy = new Proxy(
      { laneId: 'a', tier: 0, attempts: [], receipts: [] },
      {
        get() {
          nestedTraps += 1;
          throw new Error('must not run');
        },
        ownKeys() {
          nestedTraps += 1;
          throw new Error('must not run');
        },
      },
    );
    expectRefusal(
      aggregateLaneHistoryRates({ lanes: [nestedProxy] }, isProxy),
      'hostile-input',
      'lanes[0]',
    );
    expect(nestedTraps).toBe(0);

    const { proxy: revoked, revoke } = Proxy.revocable({ lanes: [] }, {});
    revoke();
    expectRefusal(aggregateLaneHistoryRates(revoked, isProxy), 'hostile-input', null);

    expectRefusal(aggregateLaneHistoryRates({ lanes: [] }, undefined as never), 'hostile-input', null);
  });

  it('refuses lying length and oversized inputs before full traversal with invalid-input or input-too-large', () => {
    expectRefusal(
      aggregateLaneHistoryRates({ lanes: { length: 1e9, 0: { laneId: 'a' } } }, isProxy),
      'invalid-input',
      'lanes',
    );
    expectRefusal(
      aggregatePassTimings({ timings: { length: 1e9, 0: passTiming(10) } }, isProxy),
      'invalid-input',
      'timings',
    );
    expectRefusal(
      evaluateOrderingThrottle(
        { freeSlots: 1, passTiming: null, gateQueueDepth: null, candidates: { length: 1e9 } },
        isProxy,
      ),
      'invalid-input',
      'candidates',
    );

    let lengthTrapRuns = 0;
    const lyingLengthProxy = new Proxy([{ laneId: 'a' }], {
      getOwnPropertyDescriptor(target, property) {
        lengthTrapRuns += 1;
        const descriptor = Reflect.getOwnPropertyDescriptor(target, property);
        if (property === 'length' && descriptor !== undefined) {
          return { ...descriptor, value: 1e9 };
        }
        return descriptor;
      },
    });
    expectRefusal(
      aggregateLaneHistoryRates({ lanes: lyingLengthProxy }, isProxy),
      'hostile-input',
      'lanes',
    );
    expect(lengthTrapRuns).toBe(0);

    let laneGetterRuns = 0;
    const oversizedLanes: unknown[] = new Array(MAX_RATE_LANES + 1);
    Object.defineProperty(oversizedLanes, 0, {
      enumerable: true,
      configurable: true,
      get() {
        laneGetterRuns += 1;
        throw new Error('must not run');
      },
    });
    // The getter is refused unread; the list is also over its own cap when dense.
    expectRefusal(aggregateLaneHistoryRates({ lanes: oversizedLanes }, isProxy), 'hostile-input', 'lanes[0]');
    expect(laneGetterRuns).toBe(0);
    expectRefusal(
      aggregateLaneHistoryRates({ lanes: new Array(MAX_RATE_LANES + 1).fill({ laneId: 'a' }) }, isProxy),
      'input-too-large',
      'lanes',
    );

    let timingGetterRuns = 0;
    const oversizedTimings: unknown[] = new Array(MAX_PASS_TIMING_RECORDS + 1);
    Object.defineProperty(oversizedTimings, 0, {
      enumerable: true,
      configurable: true,
      get() {
        timingGetterRuns += 1;
        throw new Error('must not run');
      },
    });
    expectRefusal(aggregatePassTimings({ timings: oversizedTimings }, isProxy), 'hostile-input', 'timings[0]');
    expect(timingGetterRuns).toBe(0);
    expectRefusal(
      aggregatePassTimings({ timings: new Array(MAX_PASS_TIMING_RECORDS + 1).fill(passTiming(10)) }, isProxy),
      'input-too-large',
      'timings',
    );

    let candidateGetterRuns = 0;
    const oversizedCandidates: unknown[] = new Array(MAX_THROTTLE_CANDIDATES + 1);
    Object.defineProperty(oversizedCandidates, 0, {
      enumerable: true,
      configurable: true,
      get() {
        candidateGetterRuns += 1;
        throw new Error('must not run');
      },
    });
    expectRefusal(
      evaluateOrderingThrottle(
        { freeSlots: 1, passTiming: null, gateQueueDepth: null, candidates: oversizedCandidates },
        isProxy,
      ),
      'hostile-input',
      'candidates[0]',
    );
    expect(candidateGetterRuns).toBe(0);
    expectRefusal(
      evaluateOrderingThrottle(
        {
          freeSlots: 1,
          passTiming: null,
          gateQueueDepth: null,
          candidates: new Array(MAX_THROTTLE_CANDIDATES + 1).fill({ id: 'a', costMinutes: null }),
        },
        isProxy,
      ),
      'input-too-large',
      'candidates',
    );

    let packageGetterRuns = 0;
    const oversizedPackages: unknown[] = new Array(5_001);
    Object.defineProperty(oversizedPackages, 0, {
      enumerable: true,
      configurable: true,
      get() {
        packageGetterRuns += 1;
        throw new Error('must not run');
      },
    });
    expectRefusal(
      aggregateLaneHistoryRates(
        {
          lanes: [
            {
              laneId: 'a',
              tier: 0,
              ownedPaths: [],
              packages: oversizedPackages,
              attempts: [],
              receipts: [],
            },
          ],
        },
        isProxy,
      ),
      'input-too-large',
      'lanes[0].packages',
    );
    expect(packageGetterRuns).toBe(0);
  });

  it('refuses prototype-polluting keys (__proto__, constructor, prototype) and unknown keys with invalid-input without mutating Object.prototype', () => {
    const pollutedRoot: Record<string, unknown> = { lanes: [] };
    Object.defineProperty(pollutedRoot, '__proto__', {
      value: [],
      enumerable: true,
      configurable: true,
      writable: true,
    });
    expectRefusal(aggregateLaneHistoryRates(pollutedRoot, isProxy), 'invalid-input', '.__proto__');

    expectRefusal(
      aggregateLaneHistoryRates(
        { lanes: [{ laneId: 'a', tier: 0, attempts: [], receipts: [], constructor: 'bad' }] },
        isProxy,
      ),
      'invalid-input',
      'lanes[0].constructor',
    );
    expectRefusal(
      aggregateLaneHistoryRates(
        { lanes: [{ laneId: 'a', tier: 0, attempts: [], receipts: [], prototype: 'bad' }] },
        isProxy,
      ),
      'invalid-input',
      'lanes[0].prototype',
    );
    expectRefusal(
      aggregateLaneHistoryRates(
        { lanes: [{ laneId: 'a', tier: 0, attempts: [], receipts: [], extra: true }] },
        isProxy,
      ),
      'invalid-input',
      'lanes[0].extra',
    );
    expectRefusal(
      evaluateOrderingThrottle(
        {
          freeSlots: 1,
          passTiming: null,
          gateQueueDepth: null,
          candidates: [{ id: 'a', costMinutes: 1, constructor: 'bad' }],
        },
        isProxy,
      ),
      'invalid-input',
      'candidates[0].constructor',
    );

    expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
    expect(DEFAULT_ORDERING_THROTTLE_POLICY).toEqual({
      slowPassSeconds: 120,
      gateQueueDepth: 5,
      maxStartsWhenThrottled: 1,
    });
  });
});
