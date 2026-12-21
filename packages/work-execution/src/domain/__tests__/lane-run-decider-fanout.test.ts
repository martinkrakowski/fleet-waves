/**
 * Domain tests for the pure best-of-n fan-out decider.
 *
 * Every title states what the test asserts and every body proves it: the
 * accepted paths assert the exact decision, and every refusal is asserted
 * with its named reason, so no test survives an implementation that answers
 * one constant.
 *
 * Hostile-input posture: the decider takes its facts as untrusted input and
 * reads them once through the shared plain-data snapshot, so a null, an
 * undefined, a wrong primitive, an array hole, a getter, a Proxy, a lying
 * length, a prototype-polluting key or a candidate count over the bound is a
 * typed refusal and never a throw. The Proxy detector is injected (the Node
 * `types.isProxy`); a detector that is not a function or that throws is
 * refused, and so is a missing one (the detector is required),
 * because an object cannot be proven not to be a Proxy.
 */
import { describe, expect, it } from 'vitest';
import { types } from 'node:util';

import { LaneRun } from '../entities/LaneRun.js';
import type { LaneRunRecord } from '../lane-run-records.js';
import {
  nextLaneRunAction,
  type LaneRunAttemptFact,
  type LaneRunDecision,
} from '../lane-run-decider.js';
import {
  FANOUT_CANDIDATE_SNAPSHOT_LIMITS,
  FANOUT_DECIDER_MAX_CANDIDATES,
  decideFanOutProgress,
  fanOutInconsistencyDetailOf,
  nextLaneRunFanOutAction,
  type FanOutCandidateFact,
  type FanOutProgressResult,
  type LaneRunFanOutDecision,
  type LaneRunFanOutFacts,
} from '../lane-run-decider-fanout.js';

const detector = (value: unknown): boolean => types.isProxy(value);

type FanOutInput = Record<string, unknown>;

function candidate(overrides: Partial<FanOutCandidateFact> = {}): FanOutCandidateFact {
  return {
    attemptId: 'attempt-0',
    round: 0,
    seatIndex: 0,
    phase: 'prepared',
    dispatchResult: 'none',
    head12: null,
    gate: 'none',
    gatePassedAtIso: null,
    gateTerminalFailed: false,
    cancellationCleanup: 'pending',
    ...overrides,
  };
}

function input(overrides: Partial<FanOutInput> = {}): FanOutInput {
  return {
    state: 'ready',
    tier: 1,
    round: 0,
    costCeilingReached: false,
    fanOut: 'best-of-n',
    fanOutN: 2,
    fanOutBudgetUsd: 10,
    fanOutWinnerAttemptId: null,
    fanOutCandidates: [
      candidate({ attemptId: 'attempt-0', seatIndex: 0 }),
      candidate({ attemptId: 'attempt-1', seatIndex: 1 }),
    ],
    ...overrides,
  };
}

describe('decideFanOutProgress', () => {
  it('fan-out-progress batches up to 3 prepared attempts into dispatchAttemptIds', () => {
    const result = decideFanOutProgress(
      input({
        fanOutN: 3,
        fanOutCandidates: [
          candidate({ attemptId: 'attempt-0', seatIndex: 0 }),
          candidate({ attemptId: 'attempt-1', seatIndex: 1 }),
          candidate({ attemptId: 'attempt-2', seatIndex: 2 }),
        ],
      }),
      detector,
    );

    expect(result).toEqual({
      ok: true,
      decision: {
        kind: 'fan-out-progress',
        dispatchAttemptIds: ['attempt-0', 'attempt-1', 'attempt-2'],
        collectAttemptIds: [],
        gateAttemptIds: [],
        cancelAttemptIds: [],
        winnerAttemptId: null,
      },
    });
  });

  it('fan-out-progress returns an ended candidate in collectAttemptIds and never stalls it as facts-inconsistent', () => {
    const result = decideFanOutProgress(
      input({
        state: 'collecting',
        fanOutCandidates: [
          candidate({ attemptId: 'attempt-ended', seatIndex: 0, phase: 'ended', dispatchResult: 'started' }),
          candidate({ attemptId: 'attempt-running', seatIndex: 1, phase: 'running', dispatchResult: 'started' }),
        ],
      }),
      detector,
    );

    expect(result).toEqual({
      ok: true,
      decision: {
        kind: 'fan-out-progress',
        dispatchAttemptIds: [],
        collectAttemptIds: ['attempt-ended'],
        gateAttemptIds: [],
        cancelAttemptIds: [],
        winnerAttemptId: null,
      },
    });
  });

  it('fan-out-progress batches collected un-gated attempts into gateAttemptIds', () => {
    const result = decideFanOutProgress(
      input({
        state: 'gating',
        fanOutCandidates: [
          candidate({
            attemptId: 'attempt-collected',
            seatIndex: 0,
            phase: 'collected',
            dispatchResult: 'started',
          }),
          candidate({ attemptId: 'attempt-running', seatIndex: 1, phase: 'running', dispatchResult: 'started' }),
        ],
      }),
      detector,
    );

    expect(result).toEqual({
      ok: true,
      decision: {
        kind: 'fan-out-progress',
        dispatchAttemptIds: [],
        collectAttemptIds: [],
        gateAttemptIds: ['attempt-collected'],
        cancelAttemptIds: [],
        winnerAttemptId: null,
      },
    });
  });

  it('winner tie-break picks earliest gatePassedAtIso then bytewise-smaller attemptId', () => {
    const result = decideFanOutProgress(
      input({
        fanOutN: 3,
        fanOutCandidates: [
          candidate({
            attemptId: 'attempt-later',
            seatIndex: 0,
            phase: 'collected',
            dispatchResult: 'started',
            head12: 'abcdef012345',
            gate: 'passed',
            gatePassedAtIso: '2026-12-19T10:01:00.000Z',
          }),
          candidate({
            attemptId: 'attempt-b',
            seatIndex: 1,
            phase: 'collected',
            dispatchResult: 'started',
            head12: 'abcdef012345',
            gate: 'passed',
            gatePassedAtIso: '2026-12-19T10:00:00.000Z',
          }),
          candidate({
            attemptId: 'attempt-c',
            seatIndex: 2,
            phase: 'collected',
            dispatchResult: 'started',
            head12: 'abcdef012345',
            gate: 'passed',
            gatePassedAtIso: '2026-12-19T10:00:00.000Z',
          }),
        ],
      }),
      detector,
    );

    expect(result).toEqual({
      ok: true,
      decision: {
        kind: 'fan-out-progress',
        dispatchAttemptIds: [],
        collectAttemptIds: [],
        gateAttemptIds: [],
        cancelAttemptIds: [],
        winnerAttemptId: 'attempt-b',
      },
    });
  });

  it('a stored winner whose candidate did not pass the gate is invalid-input', () => {
    const result = decideFanOutProgress(
      input({
        fanOutWinnerAttemptId: 'attempt-0',
        fanOutCandidates: [
          candidate({ attemptId: 'attempt-0', seatIndex: 0 }),
          candidate({ attemptId: 'attempt-1', seatIndex: 1 }),
        ],
      }),
      detector,
    );

    expect(result).toEqual({ ok: false, reason: 'invalid-input' });
  });

  it('fan-out-progress keeps a cancelled loser in cancelAttemptIds until its cleanup is complete', () => {
    const winner = candidate({
      attemptId: 'attempt-winner',
      seatIndex: 0,
      phase: 'collected',
      dispatchResult: 'started',
      head12: 'abcdef012345',
      gate: 'passed',
      gatePassedAtIso: '2026-12-19T10:00:00.000Z',
    });
    const pendingCleanup = candidate({
      attemptId: 'attempt-loser',
      seatIndex: 1,
      phase: 'cancelled',
      dispatchResult: 'started',
      cancellationCleanup: 'pending',
    });

    expect(
      decideFanOutProgress(
        input({
          state: 'gating',
          fanOutWinnerAttemptId: 'attempt-winner',
          fanOutCandidates: [winner, pendingCleanup],
        }),
        detector,
      ),
    ).toEqual({
      ok: true,
      decision: {
        kind: 'fan-out-progress',
        dispatchAttemptIds: [],
        collectAttemptIds: [],
        gateAttemptIds: [],
        cancelAttemptIds: ['attempt-loser'],
        waitReason: 'cancel-cleanup-pending',
        winnerAttemptId: 'attempt-winner',
      },
    });

    expect(
      decideFanOutProgress(
        input({
          state: 'gating',
          fanOutWinnerAttemptId: 'attempt-winner',
          fanOutCandidates: [
            winner,
            { ...pendingCleanup, cancellationCleanup: 'complete' },
          ],
        }),
        detector,
      ),
    ).toEqual({ ok: true, decision: { kind: 'enter', to: 'brief-check' } });
  });

  it('committed winner with all losers cancelled and cleaned enters brief-check from gating', () => {
    const result = decideFanOutProgress(
      input({
        state: 'gating',
        fanOutWinnerAttemptId: 'attempt-winner',
        fanOutCandidates: [
          candidate({
            attemptId: 'attempt-winner',
            seatIndex: 0,
            phase: 'collected',
            dispatchResult: 'started',
            head12: 'abcdef012345',
            gate: 'passed',
            gatePassedAtIso: '2026-12-19T10:00:00.000Z',
          }),
          candidate({
            attemptId: 'attempt-loser',
            seatIndex: 1,
            phase: 'cancelled',
            dispatchResult: 'started',
            cancellationCleanup: 'complete',
          }),
        ],
      }),
      detector,
    );

    expect(result).toEqual({ ok: true, decision: { kind: 'enter', to: 'brief-check' } });
  });

  it('all candidates terminally failed parks once with blocker-after-round-2 and a blocked phase alone is not terminal', () => {
    const terminal = input({
      state: 'gating',
      fanOutCandidates: [
        candidate({
          attemptId: 'attempt-terminal',
          seatIndex: 0,
          phase: 'ended',
          dispatchResult: 'started',
          gateTerminalFailed: true,
        }),
        candidate({
          attemptId: 'attempt-failed-gate',
          seatIndex: 1,
          phase: 'collected',
          dispatchResult: 'started',
          gate: 'failed',
        }),
      ],
    });
    const expectedPark = {
      ok: true,
      decision: {
        kind: 'park',
        reason: 'blocker-after-round-2',
        qualifier: null,
        parkedFrom: 'gating',
      },
    };

    expect(decideFanOutProgress(terminal, detector)).toEqual(expectedPark);
    expect(decideFanOutProgress(terminal, detector)).toEqual(expectedPark);

    expect(
      decideFanOutProgress(
        input({
          state: 'gating',
          fanOutCandidates: [
            candidate({ attemptId: 'attempt-blocked-0', seatIndex: 0, phase: 'blocked', dispatchResult: 'started' }),
            candidate({ attemptId: 'attempt-blocked-1', seatIndex: 1, phase: 'blocked', dispatchResult: 'started' }),
          ],
        }),
        detector,
      ),
    ).toEqual({ ok: true, decision: { kind: 'fan-out-wait', reason: 'candidate-blocked' } });
  });

  it('costCeilingReached parks cost-ceiling with no winner and after loser cleanup with a winner, never dispatching or gating', () => {
    const noWinner = decideFanOutProgress(input({ costCeilingReached: true }), detector);
    expect(noWinner).toEqual({
      ok: true,
      decision: {
        kind: 'park',
        reason: 'cost-ceiling',
        qualifier: null,
        parkedFrom: 'ready',
      },
    });

    const winner = candidate({
      attemptId: 'attempt-winner',
      seatIndex: 0,
      phase: 'collected',
      dispatchResult: 'started',
      head12: 'abcdef012345',
      gate: 'passed',
      gatePassedAtIso: '2026-12-19T10:00:00.000Z',
    });
    const loser = candidate({
      attemptId: 'attempt-loser',
      seatIndex: 1,
      phase: 'cancelled',
      dispatchResult: 'started',
      cancellationCleanup: 'pending',
    });

    expect(
      decideFanOutProgress(
        input({
          state: 'gating',
          costCeilingReached: true,
          fanOutWinnerAttemptId: 'attempt-winner',
          fanOutCandidates: [winner, loser],
        }),
        detector,
      ),
    ).toEqual({
      ok: true,
      decision: {
        kind: 'fan-out-progress',
        dispatchAttemptIds: [],
        collectAttemptIds: [],
        gateAttemptIds: [],
        cancelAttemptIds: ['attempt-loser'],
        waitReason: 'cancel-cleanup-pending',
        winnerAttemptId: 'attempt-winner',
      },
    });

    expect(
      decideFanOutProgress(
        input({
          state: 'gating',
          costCeilingReached: true,
          fanOutWinnerAttemptId: 'attempt-winner',
          fanOutCandidates: [winner, { ...loser, cancellationCleanup: 'complete' }],
        }),
        detector,
      ),
    ).toEqual({
      ok: true,
      decision: {
        kind: 'park',
        reason: 'cost-ceiling',
        qualifier: null,
        parkedFrom: 'gating',
      },
    });
  });

  it('malformed and adversarial inputs (null, undefined, wrong primitive, array holes, getters, Proxy, lying length, prototype pollution, more than 3 candidates) refuse with typed result and bounded cost', () => {
    expect(decideFanOutProgress(null, detector)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(decideFanOutProgress(undefined, detector)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(decideFanOutProgress(7, detector)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(decideFanOutProgress('bad', detector)).toEqual({ ok: false, reason: 'invalid-input' });

    const holes = new Array(2);
    expect(decideFanOutProgress(holes, detector)).toEqual({ ok: false, reason: 'hostile-input' });

    let getterCalls = 0;
    const getter = {
      get state(): string {
        getterCalls += 1;
        return 'ready';
      },
    };
    expect(decideFanOutProgress(getter, detector)).toEqual({ ok: false, reason: 'hostile-input' });
    expect(getterCalls).toBe(0);

    let proxyTraps = 0;
    const trapped = new Proxy(candidate(), {
      get(): never {
        proxyTraps += 1;
        throw new Error('proxy trap');
      },
      getOwnPropertyDescriptor(): never {
        proxyTraps += 1;
        throw new Error('proxy trap');
      },
      ownKeys(): never {
        proxyTraps += 1;
        throw new Error('proxy trap');
      },
    });
    expect(
      decideFanOutProgress(
        input({
          fanOutCandidates: [candidate({ attemptId: 'attempt-0', seatIndex: 0 }), trapped],
        }),
        detector,
      ),
    ).toEqual({ ok: false, reason: 'hostile-input' });
    expect(proxyTraps).toBe(0);

    expect(
      decideFanOutProgress(
        input({
          fanOutCandidates: { 0: candidate(), length: 2 ** 32 },
        }),
        detector,
      ),
    ).toEqual({ ok: false, reason: 'invalid-input' });
    expect(decideFanOutProgress(input({ fanOutCandidates: 7 }), detector)).toEqual({
      ok: false,
      reason: 'invalid-input',
    });

    const pollutingRoot = input();
    Object.defineProperty(pollutingRoot, 'constructor', {
      value: 'polluted',
      enumerable: true,
      configurable: true,
      writable: true,
    });
    expect(decideFanOutProgress(pollutingRoot, detector)).toEqual({ ok: false, reason: 'hostile-input' });

    const pollutingCandidate = candidate({ attemptId: 'attempt-0', seatIndex: 0 });
    Object.defineProperty(pollutingCandidate, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
      writable: true,
    });
    expect(
      decideFanOutProgress(
        input({
          fanOutCandidates: [pollutingCandidate, candidate({ attemptId: 'attempt-1', seatIndex: 1 })],
        }),
        detector,
      ),
    ).toEqual({ ok: false, reason: 'hostile-input' });

    let oversizedGetterCalls = 0;
    const oversizedCandidates = Array.from({ length: FANOUT_DECIDER_MAX_CANDIDATES + 1 }, (_, index) => {
      const value = candidate({ attemptId: `attempt-${index}`, seatIndex: index });
      Object.defineProperty(value, 'attemptId', {
        get(): string {
          oversizedGetterCalls += 1;
          return `attempt-${index}`;
        },
        enumerable: true,
        configurable: true,
      });
      return value;
    });
    expect(decideFanOutProgress(input({ fanOutN: 4, fanOutCandidates: oversizedCandidates }), detector)).toEqual({
      ok: false,
      reason: 'hostile-input',
    });
    expect(oversizedGetterCalls).toBe(0);

    const wide = (): Record<string, unknown> => {
      const value: Record<string, unknown> = {};
      for (let index = 0; index < 20; index += 1) {
        value[`key-${index}`] = { first: 1, second: 2, third: 3 };
      }
      return value;
    };
    let detectorCalls = 0;
    const countingDetector = (value: unknown): boolean => {
      detectorCalls += 1;
      return types.isProxy(value);
    };
    const overNodeBound = decideFanOutProgress(
      input({
        fanOutN: 3,
        fanOutCandidates: [
          candidate({ attemptId: 'attempt-0', seatIndex: 0, extraA: wide(), extraB: wide(), extraC: wide() } as never),
          candidate({ attemptId: 'attempt-1', seatIndex: 1, extraA: wide(), extraB: wide(), extraC: wide() } as never),
          candidate({ attemptId: 'attempt-2', seatIndex: 2, extraA: wide(), extraB: wide(), extraC: wide() } as never),
        ],
      }),
      countingDetector,
    );
    expect(overNodeBound).toEqual({ ok: false, reason: 'hostile-input' });
    expect(detectorCalls).toBeLessThanOrEqual(FANOUT_CANDIDATE_SNAPSHOT_LIMITS.maxNodes);

    expect(decideFanOutProgress(input(), 7 as never)).toEqual({ ok: false, reason: 'hostile-input' });
    expect(
      decideFanOutProgress(input(), () => {
        throw new Error('detector failed');
      }),
    ).toEqual({ ok: false, reason: 'hostile-input' });

    // Without a detector no value can be proven not to be a Proxy, so the
    // object input is refused before any reflection runs.
    expect(decideFanOutProgress(input(), undefined as never)).toEqual({ ok: false, reason: 'hostile-input' });
  });

  it('without an injected detector a Proxy input is refused as hostile-input and no trap runs', () => {
    let proxyTraps = 0;
    const trapped = new Proxy(candidate(), {
      get(): never {
        proxyTraps += 1;
        throw new Error('proxy trap');
      },
      getOwnPropertyDescriptor(): never {
        proxyTraps += 1;
        throw new Error('proxy trap');
      },
      ownKeys(): never {
        proxyTraps += 1;
        throw new Error('proxy trap');
      },
    });

    expect(
      decideFanOutProgress(
        input({
          fanOutCandidates: [candidate({ attemptId: 'attempt-0', seatIndex: 0 }), trapped],
        }),
        undefined as never,
      ),
    ).toEqual({ ok: false, reason: 'hostile-input' });
    expect(proxyTraps).toBe(0);

    // An ordinary object is refused the same way: without a detector it
    // cannot be proven not to be a Proxy.
    expect(decideFanOutProgress(input(), undefined as never)).toEqual({ ok: false, reason: 'hostile-input' });

    // The detector is required: a missing one is refused whatever the input.
    expect(decideFanOutProgress(null, undefined as never)).toEqual({ ok: false, reason: 'hostile-input' });
    expect(decideFanOutProgress(undefined, undefined as never)).toEqual({ ok: false, reason: 'hostile-input' });
  });

  it('unknown phase, dispatch result or gate verdict and duplicate attempt or seat ids are invalid-input', () => {
    const invalidInputs: unknown[] = [
      input({ state: 'fixing' }),
      input({ fanOut: 'off' }),
      input({ tier: 2 }),
      input({ round: 1 }),
      input({ fanOutN: 1 }),
      input({ fanOutN: 4 }),
      input({ fanOutN: 3 }),
      input({ fanOutWinnerAttemptId: 7 }),
      input({
        fanOutCandidates: [
          candidate({ attemptId: 'duplicate', seatIndex: 0 }),
          candidate({ attemptId: 'duplicate', seatIndex: 1 }),
        ],
      }),
      input({
        fanOutCandidates: [
          candidate({ attemptId: 'attempt-0', seatIndex: 0 }),
          candidate({ attemptId: 'attempt-1', seatIndex: 0 }),
        ],
      }),
      input({
        fanOutCandidates: [
          candidate({ attemptId: 'attempt-0', seatIndex: 0, phase: 'mystery' as never }),
          candidate({ attemptId: 'attempt-1', seatIndex: 1 }),
        ],
      }),
      input({
        fanOutCandidates: [
          candidate({ attemptId: 'attempt-0', seatIndex: 0, dispatchResult: 'mystery' as never }),
          candidate({ attemptId: 'attempt-1', seatIndex: 1 }),
        ],
      }),
      input({
        fanOutCandidates: [
          candidate({ attemptId: 'attempt-0', seatIndex: 0, gate: 'mystery' as never }),
          candidate({ attemptId: 'attempt-1', seatIndex: 1 }),
        ],
      }),
      input({
        fanOutCandidates: [
          candidate({ attemptId: 'attempt-0', seatIndex: 0, gate: 'passed' }),
          candidate({ attemptId: 'attempt-1', seatIndex: 1 }),
        ],
      }),
      input({
        fanOutCandidates: [
          candidate({
            attemptId: 'attempt-0',
            seatIndex: 0,
            head12: 'abcdef012345',
            gate: 'passed',
            gatePassedAtIso: 'not-a-date',
          }),
          candidate({ attemptId: 'attempt-1', seatIndex: 1 }),
        ],
      }),
      input({
        fanOutWinnerAttemptId: 'missing',
        fanOutCandidates: [
          candidate({ attemptId: 'attempt-0', seatIndex: 0 }),
          candidate({ attemptId: 'attempt-1', seatIndex: 1 }),
        ],
      }),
      input({
        fanOutWinnerAttemptId: 'attempt-0',
        fanOutCandidates: [
          candidate({ attemptId: 'attempt-0', seatIndex: 0, gate: 'failed' }),
          candidate({ attemptId: 'attempt-1', seatIndex: 1 }),
        ],
      }),
      input({
        fanOutCandidates: [
          candidate({ attemptId: 'attempt-0', seatIndex: 0, phase: 'prepared', gateTerminalFailed: true }),
          candidate({ attemptId: 'attempt-1', seatIndex: 1 }),
        ],
      }),
      input({
        fanOutCandidates: [
          candidate({ attemptId: 'attempt-0', seatIndex: 0, phase: 'dispatching', gateTerminalFailed: true }),
          candidate({ attemptId: 'attempt-1', seatIndex: 1 }),
        ],
      }),
      input({
        fanOutCandidates: [
          candidate({ attemptId: 'attempt-0', seatIndex: 0, phase: 'running', gateTerminalFailed: true }),
          candidate({ attemptId: 'attempt-1', seatIndex: 1 }),
        ],
      }),
      input({
        fanOutCandidates: [
          candidate({ attemptId: '', seatIndex: 0 }),
          candidate({ attemptId: 'attempt-1', seatIndex: 1 }),
        ],
      }),
      input({
        fanOutCandidates: [
          candidate({ attemptId: 'attempt\n0', seatIndex: 0 }),
          candidate({ attemptId: 'attempt-1', seatIndex: 1 }),
        ],
      }),
      input({
        fanOutCandidates: [
          candidate({ attemptId: 'a'.repeat(257), seatIndex: 0 }),
          candidate({ attemptId: 'attempt-1', seatIndex: 1 }),
        ],
      }),
      input({
        fanOutCandidates: [
          candidate({ attemptId: 'attempt-0', seatIndex: 0, round: -1 }),
          candidate({ attemptId: 'attempt-1', seatIndex: 1 }),
        ],
      }),
      input({
        fanOutCandidates: [
          candidate({ attemptId: 'attempt-0', seatIndex: 0, round: 3 }),
          candidate({ attemptId: 'attempt-1', seatIndex: 1 }),
        ],
      }),
      input({
        fanOutCandidates: [
          candidate({ attemptId: 'attempt-0', seatIndex: -1 }),
          candidate({ attemptId: 'attempt-1', seatIndex: 1 }),
        ],
      }),
      input({
        fanOutCandidates: [
          candidate({ attemptId: 'attempt-0', seatIndex: 0, head12: 7 as never }),
          candidate({ attemptId: 'attempt-1', seatIndex: 1 }),
        ],
      }),
      input({
        fanOutCandidates: [
          candidate({ attemptId: 'attempt-0', seatIndex: 0, cancellationCleanup: 'mystery' as never }),
          candidate({ attemptId: 'attempt-1', seatIndex: 1 }),
        ],
      }),
    ];

    for (const value of invalidInputs) {
      expect(decideFanOutProgress(value, detector)).toEqual({ ok: false, reason: 'invalid-input' });
    }
  });
});

describe('decideFanOutProgress winner eligibility, required keys, time form, rounds and unknown keys', () => {
  const HEAD = 'abcdef012345';

  function passed(attemptId: string, seatIndex: number, overrides: Partial<FanOutCandidateFact> = {}): FanOutCandidateFact {
    return candidate({
      attemptId,
      seatIndex,
      phase: 'collected',
      dispatchResult: 'started',
      head12: HEAD,
      gate: 'passed',
      gatePassedAtIso: '2026-12-19T10:00:00.000Z',
      ...overrides,
    });
  }

  it('never chooses a passed candidate that is not collected, is terminally failed or has no head', () => {
    const ineligible: readonly Partial<FanOutCandidateFact>[] = [
      { phase: 'running' },
      { phase: 'cancelled' },
      { phase: 'ended' },
      { gateTerminalFailed: true },
      { head12: null },
    ];
    for (const overrides of ineligible) {
      const result = decideFanOutProgress(
        input({
          state: 'gating',
          fanOutCandidates: [
            passed('attempt-0', 0, overrides),
            candidate({ attemptId: 'attempt-1', seatIndex: 1, phase: 'running', dispatchResult: 'started' }),
          ],
        }),
        detector,
      );
      expect(result.ok && result.decision.kind === 'fan-out-progress' ? result.decision.winnerAttemptId : null).toBeNull();
    }

    // The eligible candidate wins even when an ineligible one passed earlier.
    expect(
      decideFanOutProgress(
        input({
          state: 'gating',
          fanOutCandidates: [
            passed('attempt-early', 0, { head12: null, gatePassedAtIso: '2026-12-19T09:00:00.000Z' }),
            passed('attempt-late', 1, { gatePassedAtIso: '2026-12-19T11:00:00.000Z' }),
          ],
        }),
        detector,
      ),
    ).toEqual({
      ok: true,
      decision: {
        kind: 'fan-out-progress',
        dispatchAttemptIds: [],
        collectAttemptIds: [],
        gateAttemptIds: [],
        cancelAttemptIds: [],
        winnerAttemptId: 'attempt-late',
      },
    });
  });

  it('refuses a stored winner that is not collected, is terminally failed or has no head as invalid-input', () => {
    const ineligible: readonly Partial<FanOutCandidateFact>[] = [
      { phase: 'running' },
      { phase: 'cancelled' },
      { gateTerminalFailed: true },
      { head12: null },
    ];
    for (const overrides of ineligible) {
      expect(
        decideFanOutProgress(
          input({
            state: 'gating',
            fanOutWinnerAttemptId: 'attempt-0',
            fanOutCandidates: [
              passed('attempt-0', 0, overrides),
              candidate({ attemptId: 'attempt-1', seatIndex: 1, phase: 'cancelled', cancellationCleanup: 'complete' }),
            ],
          }),
          detector,
        ),
      ).toEqual({ ok: false, reason: 'invalid-input' });
    }
  });

  it('requires the fanOutWinnerAttemptId key: an absent key is invalid-input and an explicit null is stated', () => {
    const withoutKey = input();
    delete withoutKey['fanOutWinnerAttemptId'];
    expect(decideFanOutProgress(withoutKey, detector)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(decideFanOutProgress(input({ fanOutWinnerAttemptId: undefined }), detector)).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    expect(decideFanOutProgress(input({ fanOutWinnerAttemptId: null }), detector).ok).toBe(true);
  });

  it('accepts gatePassedAtIso only in the strict UTC ISO form', () => {
    // The exact form `Date.prototype.toISOString` writes: three fraction digits.
    const accepted = ['2026-12-19T10:00:00.000Z', '2026-12-19T23:59:59.999Z', new Date(0).toISOString()];
    const refusedForms = [
      '2026-12-19T10:00:00',
      '2026-12-19T10:00:00+02:00',
      '2026-12-19T10:00:00-05:00',
      '2026-12-19 10:00:00Z',
      '2026-12-19T10:00Z',
      '2026-12-19T10:00:00z',
      '2026-12-19T10:00:00.Z',
      '2026-12-19T10:00:00Zjunk',
      '2026-12-19T10:00:00Z',
      '2026-12-19T10:00:00.1Z',
      '2026-12-19T10:00:00.12Z',
      '2026-12-19T10:00:00.1234Z',
      '2026-12-19T10:00:00.123456Z',
      '+002026-12-19T10:00:00.000Z',
      '2026-02-31T10:00:00Z',
      'Sat, 19 Dec 2026 10:00:00 GMT',
    ];
    for (const gatePassedAtIso of accepted) {
      const result = decideFanOutProgress(
        input({ state: 'gating', fanOutCandidates: [passed('attempt-0', 0, { gatePassedAtIso }), passed('attempt-1', 1, { gatePassedAtIso })] }),
        detector,
      );
      expect(result.ok).toBe(true);
    }
    for (const gatePassedAtIso of refusedForms) {
      expect(
        decideFanOutProgress(
          input({ state: 'gating', fanOutCandidates: [passed('attempt-0', 0, { gatePassedAtIso }), passed('attempt-1', 1)] }),
          detector,
        ),
      ).toEqual({ ok: false, reason: 'invalid-input' });
    }
  });

  it('answers facts-inconsistent when a candidate round differs from the run round', () => {
    expect(
      decideFanOutProgress(
        input({
          fanOutCandidates: [
            candidate({ attemptId: 'attempt-0', seatIndex: 0, round: 1 }),
            candidate({ attemptId: 'attempt-1', seatIndex: 1 }),
          ],
        }),
        detector,
      ),
    ).toEqual({ ok: true, decision: { kind: 'wait', reason: 'facts-inconsistent' } });
    // A winner on the wrong round is not chosen either.
    expect(
      decideFanOutProgress(
        input({
          state: 'gating',
          fanOutCandidates: [passed('attempt-0', 0, { round: 1 }), passed('attempt-1', 1)],
        }),
        detector,
      ),
    ).toEqual({ ok: true, decision: { kind: 'wait', reason: 'facts-inconsistent' } });
  });

  it('refuses an unknown root key with its own reason and still reports polluting keys as hostile-input', () => {
    expect(decideFanOutProgress(input({ candidates: [] }), detector)).toEqual({ ok: false, reason: 'unknown-key' });
    expect(decideFanOutProgress(input({ extra: 1 }), detector)).toEqual({ ok: false, reason: 'unknown-key' });
    expect(decideFanOutProgress(input({ isProxy: true }), detector)).toEqual({ ok: false, reason: 'unknown-key' });
    expect(
      decideFanOutProgress(JSON.parse('{"state":"ready","__proto__":{"x":1}}') as unknown, detector),
    ).toEqual({ ok: false, reason: 'hostile-input' });
    // A known key set stays accepted, with or without the optional budget.
    const withoutBudget = input();
    delete withoutBudget['fanOutBudgetUsd'];
    expect(decideFanOutProgress(withoutBudget, detector).ok).toBe(true);
  });

  it('refuses sub-millisecond times, so the tie-break never compares more than it reads', () => {
    // Both would read as the same millisecond; the later one must not be accepted to win a tie-break.
    expect(
      decideFanOutProgress(
        input({
          state: 'gating',
          fanOutCandidates: [
            passed('attempt-a', 0, { gatePassedAtIso: '2026-12-19T10:00:00.000900Z' }),
            passed('attempt-b', 1, { gatePassedAtIso: '2026-12-19T10:00:00.000100Z' }),
          ],
        }),
        detector,
      ),
    ).toEqual({ ok: false, reason: 'invalid-input' });
  });

  it('waits with its own reason when candidates passed but none has a head', () => {
    for (const head12 of [null, '']) {
      expect(
        decideFanOutProgress(
          input({
            state: 'gating',
            fanOutCandidates: [
              passed('attempt-0', 0, { head12 }),
              candidate({ attemptId: 'attempt-1', seatIndex: 1, phase: 'collected', dispatchResult: 'started', gate: 'failed' }),
            ],
          }),
          detector,
        ),
      ).toEqual({ ok: true, decision: { kind: 'fan-out-wait', reason: 'passed-head-missing' } });
    }
    // A passed candidate that is terminally failed is terminal, not a wait.
    expect(
      decideFanOutProgress(
        input({
          state: 'gating',
          fanOutCandidates: [
            passed('attempt-0', 0, { gateTerminalFailed: true }),
            candidate({ attemptId: 'attempt-1', seatIndex: 1, phase: 'cancelled', cancellationCleanup: 'complete' }),
          ],
        }),
        detector,
      ),
    ).toEqual({
      ok: true,
      decision: { kind: 'park', reason: 'blocker-after-round-2', qualifier: null, parkedFrom: 'gating' },
    });
  });

  it('never answers the general facts-inconsistent wait for any accepted pair of candidate states without a stored winner', () => {
    const phases = ['prepared', 'dispatching', 'running', 'blocked', 'ended', 'collected', 'cancelled'] as const;
    const gates = ['none', 'pending', 'passed', 'failed', 'unknown', 'congested'] as const;
    let accepted = 0;
    const states: FanOutCandidateFact[] = [];
    for (const phase of phases) {
      for (const gate of gates) {
        // The dispatch result only varies for a prepared candidate and the head only for a passed gate.
        for (const dispatchResult of phase === 'prepared' ? (['none', 'started'] as const) : (['started'] as const)) {
          for (const gateTerminalFailed of [false, true]) {
            for (const head12 of gate === 'passed' ? [null, HEAD] : [null]) {
              states.push(
                candidate({
                  phase,
                  gate,
                  dispatchResult,
                  gateTerminalFailed,
                  head12,
                  gatePassedAtIso: gate === 'passed' ? '2026-12-19T10:00:00.000Z' : null,
                }),
              );
            }
          }
        }
      }
    }
    for (const first of states) {
      for (const second of states) {
        const result = decideFanOutProgress(
          input({
            state: 'gating',
            fanOutCandidates: [
              { ...first, attemptId: 'attempt-0', seatIndex: 0 },
              { ...second, attemptId: 'attempt-1', seatIndex: 1 },
            ],
          }),
          detector,
        );
        if (!result.ok) {
          continue;
        }
        accepted += 1;
        expect(result.decision).not.toEqual({ kind: 'wait', reason: 'facts-inconsistent' });
      }
    }
    expect(accepted).toBeGreaterThan(1000);
    expect(states.length).toBeLessThan(200);
  });

  it('gives each wait that has no bound of its own a closed reason', () => {
    const waits = (candidates: readonly FanOutCandidateFact[], state = 'gating', winner: string | null = null): unknown =>
      decideFanOutProgress(input({ state, fanOutWinnerAttemptId: winner, fanOutCandidates: candidates }), detector);
    const blocked = (id: string, seat: number): FanOutCandidateFact =>
      candidate({ attemptId: id, seatIndex: seat, phase: 'blocked', dispatchResult: 'started' });

    expect(waits([blocked('attempt-0', 0), blocked('attempt-1', 1)])).toEqual({
      ok: true,
      decision: { kind: 'fan-out-wait', reason: 'candidate-blocked' },
    });
    expect(
      waits([
        candidate({ attemptId: 'attempt-0', seatIndex: 0, phase: 'collected', dispatchResult: 'started', gate: 'unknown' }),
        candidate({ attemptId: 'attempt-1', seatIndex: 1, phase: 'collected', dispatchResult: 'started', gate: 'failed' }),
      ]),
    ).toEqual({ ok: true, decision: { kind: 'fan-out-wait', reason: 'gate-unknown' } });
    expect(
      waits([
        candidate({ attemptId: 'attempt-0', seatIndex: 0, phase: 'collected', dispatchResult: 'started', gate: 'congested' }),
        candidate({ attemptId: 'attempt-1', seatIndex: 1, phase: 'collected', dispatchResult: 'started', gate: 'failed' }),
      ]),
    ).toEqual({ ok: true, decision: { kind: 'fan-out-wait', reason: 'gate-congested' } });
    expect(
      waits([
        candidate({ attemptId: 'attempt-0', seatIndex: 0, phase: 'prepared', dispatchResult: 'started' }),
        candidate({ attemptId: 'attempt-1', seatIndex: 1, phase: 'collected', dispatchResult: 'started', gate: 'failed' }),
      ]),
    ).toEqual({ ok: true, decision: { kind: 'fan-out-wait', reason: 'dispatch-started-unconfirmed' } });
    expect(
      waits(
        [passed('attempt-0', 0), candidate({ attemptId: 'attempt-1', seatIndex: 1, phase: 'cancelled', cancellationCleanup: 'complete' })],
        'collecting',
        'attempt-0',
      ),
    ).toEqual({ ok: true, decision: { kind: 'fan-out-wait', reason: 'winner-awaiting-gating' } });
    expect(
      waits(
        [passed('attempt-0', 0), candidate({ attemptId: 'attempt-1', seatIndex: 1, phase: 'cancelled', cancellationCleanup: 'pending' })],
        'gating',
        'attempt-0',
      ),
    ).toEqual({
      ok: true,
      decision: {
        kind: 'fan-out-progress',
        dispatchAttemptIds: [],
        collectAttemptIds: [],
        gateAttemptIds: [],
        cancelAttemptIds: ['attempt-1'],
        winnerAttemptId: 'attempt-0',
        waitReason: 'cancel-cleanup-pending',
      },
    });
    // A loser that still has to be cancelled is an action, not a wait.
    const action = waits(
      [passed('attempt-0', 0), candidate({ attemptId: 'attempt-1', seatIndex: 1, phase: 'running', dispatchResult: 'started' })],
      'gating',
      'attempt-0',
    );
    expect(action).toEqual({
      ok: true,
      decision: {
        kind: 'fan-out-progress',
        dispatchAttemptIds: [],
        collectAttemptIds: [],
        gateAttemptIds: [],
        cancelAttemptIds: ['attempt-1'],
        winnerAttemptId: 'attempt-0',
      },
    });
  });
});

describe('nextLaneRunFanOutAction', () => {
  const RUN_ID = 'run-01JB0000000000000000000000';
  const NOW = '2026-12-19T10:00:00.000Z';
  const HEAD = 'abcdef012345';

  const BASE_RECORD = {
    version: 1,
    runId: RUN_ID,
    workOrderId: 'wo-example-1',
    tier: 1,
    seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null },
    round: 0,
    attemptIds: ['attempt-0', 'attempt-1'],
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: 'policy-example-1',
  };

  function record(overrides: Record<string, unknown> = {}): LaneRunRecord {
    const result = LaneRun.create({ ...BASE_RECORD, ...overrides });
    expect(result.success).toBe(true);
    if (!result.success) {
      throw new Error('fixture must be a valid LaneRun record');
    }
    return result.value.toRecord();
  }

  /** A best-of-n record: the mode, the candidate count and the budget. */
  function bestOfNRecord(overrides: Record<string, unknown> = {}): LaneRunRecord {
    return record({ fanOut: 'best-of-n', fanOutN: 2, fanOutBudgetUsd: 10, ...overrides });
  }

  function attemptFact(overrides: Partial<LaneRunAttemptFact> = {}): LaneRunAttemptFact {
    return {
      attemptId: 'attempt-0',
      round: 0,
      seatIndex: 0,
      phase: 'running',
      stopReason: 'none',
      deadlineIso: null,
      stopsIssued: 0,
      dispatchResult: 'started',
      collection: null,
      ...overrides,
    };
  }

  function facts(overrides: Partial<LaneRunFanOutFacts> = {}): LaneRunFanOutFacts {
    return {
      state: 'ready',
      halted: false,
      stopMode: null,
      stopRequestedAtIso: null,
      stopGraceMinutes: 45,
      pendingIntent: null,
      admission: 'admitted',
      costCeilingReached: false,
      implementerSeat: { ok: true, seatIndex: 0 },
      reviewSeat: { ok: true, seatIndex: 0 },
      roundSeatIndexes: [],
      attempt: null,
      head12: null,
      acceptedHead12: null,
      gate: 'none',
      gateCongestion: null,
      gateUnknown: null,
      briefCheck: { verdict: 'none', seatIndex: null, retries: 0 },
      codeReview: { verdict: 'none', seatIndex: null, retries: 0 },
      preMerge: 'none',
      premergePost: 'none',
      mergeEnqueue: 'none',
      acceptance: 'none',
      acceptanceRetry: null,
      ci: 'pending',
      pr: null,
      refusedStep: null,
      merge: { oneWayDoor: false, policyGrant: true },
      fanOutCandidates: [
        candidate({ attemptId: 'attempt-0', seatIndex: 0 }),
        candidate({ attemptId: 'attempt-1', seatIndex: 1 }),
      ],
      ...overrides,
    };
  }

  /** The module's own answer; a refusal throws, so a renamed key fails the test. */
  function moduleDecision(result: FanOutProgressResult): LaneRunFanOutDecision {
    if (!result.ok) {
      throw new Error(`the module refused the hand-written input: ${result.reason}`);
    }
    return result.decision;
  }

  const WAIT_INCONSISTENT: LaneRunDecision = { kind: 'wait', reason: 'facts-inconsistent' };

  it('absent or off fanOut delegates identically to nextLaneRunAction', () => {
    const cases: readonly { readonly rec: LaneRunRecord; readonly given: LaneRunFanOutFacts }[] = [
      { rec: record({}), given: facts() },
      { rec: record({ fanOut: 'off' }), given: facts() },
      { rec: record({ fanOut: 'off' }), given: facts({ state: 'running', attempt: attemptFact() }) },
    ];
    for (const { rec, given } of cases) {
      expect(nextLaneRunFanOutAction(rec, given, NOW, detector)).toEqual(nextLaneRunAction(rec, given, NOW));
    }
    // The delegation is the decider's answer, not one constant.
    const answers = cases.map(({ rec, given }) => nextLaneRunFanOutAction(rec, given, NOW, detector));
    expect(answers.map((answer) => answer.kind)).toEqual(['act', 'act', 'wait']);
    expect(answers[2]).toEqual({ kind: 'wait', reason: 'lane-running' });
  });

  it('halted or stopMode overrides fan-out-progress through global guards', () => {
    const rec = bestOfNRecord();
    // Without the halt the run has a fan-out progress to make.
    expect(nextLaneRunFanOutAction(rec, facts(), NOW, detector)).toEqual({
      kind: 'fan-out-progress',
      dispatchAttemptIds: ['attempt-0', 'attempt-1'],
      collectAttemptIds: [],
      gateAttemptIds: [],
      cancelAttemptIds: [],
      winnerAttemptId: null,
    });

    const halted = facts({ halted: true });
    expect(nextLaneRunFanOutAction(rec, halted, NOW, detector)).toEqual({ kind: 'wait', reason: 'halted' });

    const stopped = facts({ state: 'running', stopMode: 'force', attempt: attemptFact() });
    expect(nextLaneRunFanOutAction(rec, stopped, NOW, detector)).toEqual({
      kind: 'act',
      step: 'stop',
      key: `${RUN_ID}/r0/stop/0`,
      round: 0,
      seatIndex: 0,
      head12: null,
      retry: null,
    });
  });

  it('an unknown fanOut value, or best-of-n on tier other than 1 or round other than 0, waits facts-inconsistent and never falls back to single-lane dispatch', () => {
    const unknownMode = { ...bestOfNRecord(), fanOut: 'sideways' } as unknown as LaneRunRecord;
    expect(nextLaneRunFanOutAction(unknownMode, facts(), NOW, detector)).toEqual(WAIT_INCONSISTENT);

    const tierTwo = bestOfNRecord({ tier: 2 });
    expect(nextLaneRunFanOutAction(tierTwo, facts(), NOW, detector)).toEqual(WAIT_INCONSISTENT);

    const roundOne = bestOfNRecord({ round: 1 });
    expect(nextLaneRunFanOutAction(roundOne, facts(), NOW, detector)).toEqual(WAIT_INCONSISTENT);

    // None of them is the single-lane answer the decider would give.
    expect(nextLaneRunAction(bestOfNRecord(), facts(), NOW)).not.toEqual(WAIT_INCONSISTENT);
  });

  it('each decideFanOutProgress refusal (missing fanOutCandidates, fanOutN mismatch, duplicate attempt or seat ids, a passed gate without a time, a winner that is not a candidate) waits facts-inconsistent', () => {
    const withoutCandidates = facts();
    delete (withoutCandidates as { fanOutCandidates?: unknown }).fanOutCandidates;

    const cases: readonly { readonly rec: LaneRunRecord; readonly given: LaneRunFanOutFacts }[] = [
      { rec: bestOfNRecord(), given: withoutCandidates },
      { rec: bestOfNRecord({ fanOutN: 3 }), given: facts() },
      {
        rec: bestOfNRecord(),
        given: facts({
          fanOutCandidates: [
            candidate({ attemptId: 'attempt-0', seatIndex: 0 }),
            candidate({ attemptId: 'attempt-0', seatIndex: 1 }),
          ],
        }),
      },
      {
        rec: bestOfNRecord(),
        given: facts({
          fanOutCandidates: [
            candidate({ attemptId: 'attempt-0', seatIndex: 0 }),
            candidate({ attemptId: 'attempt-1', seatIndex: 0 }),
          ],
        }),
      },
      {
        rec: bestOfNRecord(),
        given: facts({
          fanOutCandidates: [
            candidate({
              attemptId: 'attempt-0',
              seatIndex: 0,
              phase: 'collected',
              dispatchResult: 'started',
              head12: HEAD,
              gate: 'passed',
              gatePassedAtIso: null,
            }),
            candidate({ attemptId: 'attempt-1', seatIndex: 1 }),
          ],
        }),
      },
      {
        rec: bestOfNRecord({
          attemptIds: ['attempt-0', 'attempt-1', 'attempt-ghost'],
          fanOutWinnerAttemptId: 'attempt-ghost',
        }),
        given: facts(),
      },
    ];

    for (const { rec, given } of cases) {
      expect(nextLaneRunFanOutAction(rec, given, NOW, detector)).toEqual(WAIT_INCONSISTENT);
      // The refusal is the module's own, not some earlier one.
      expect(fanOutInconsistencyDetailOf(rec, given, NOW, detector)).toBe('invalid-input');
    }
  });

  it('a best-of-n run past the gating states delegates to nextLaneRunAction', () => {
    const cases: readonly LaneRunFanOutFacts[] = [
      facts({ state: 'brief-check', head12: HEAD }),
      facts({ state: 'code-review', head12: HEAD }),
      facts({ state: 'accepting', head12: HEAD, attempt: attemptFact({ phase: 'collected' }) }),
      facts({ state: 'watching-ci', head12: HEAD, attempt: attemptFact({ phase: 'collected' }) }),
    ];
    for (const given of cases) {
      const rec = bestOfNRecord();
      expect(nextLaneRunFanOutAction(rec, given, NOW, detector)).toEqual(nextLaneRunAction(rec, given, NOW));
    }
    // The delegation is a real decision of the decider, not one constant.
    expect(nextLaneRunFanOutAction(bestOfNRecord(), cases[0], NOW, detector)).toMatchObject({
      kind: 'act',
      step: 'brief-check',
    });
  });

  it('feeds the facts it builds into the real decideFanOutProgress and gets the same decision as the module for the same fields', () => {
    const dispatchCandidates = [
      candidate({ attemptId: 'attempt-0', seatIndex: 0 }),
      candidate({ attemptId: 'attempt-1', seatIndex: 1 }),
    ];
    const dispatchInput = {
      state: 'ready',
      tier: 1,
      round: 0,
      costCeilingReached: false,
      fanOut: 'best-of-n',
      fanOutN: 2,
      fanOutWinnerAttemptId: null,
      fanOutCandidates: dispatchCandidates,
    };
    const dispatchAnswer = moduleDecision(decideFanOutProgress(dispatchInput, detector));
    expect(dispatchAnswer).toEqual({
      kind: 'fan-out-progress',
      dispatchAttemptIds: ['attempt-0', 'attempt-1'],
      collectAttemptIds: [],
      gateAttemptIds: [],
      cancelAttemptIds: [],
      winnerAttemptId: null,
    });
    expect(nextLaneRunFanOutAction(bestOfNRecord(), facts({ fanOutCandidates: dispatchCandidates }), NOW, detector)).toEqual(
      dispatchAnswer,
    );

    const gateCandidates = [
      candidate({ attemptId: 'attempt-0', seatIndex: 0, phase: 'collected', dispatchResult: 'started' }),
      candidate({ attemptId: 'attempt-1', seatIndex: 1, phase: 'running', dispatchResult: 'started' }),
    ];
    const gateInput = {
      state: 'gating',
      tier: 1,
      round: 0,
      costCeilingReached: false,
      fanOut: 'best-of-n',
      fanOutN: 2,
      fanOutWinnerAttemptId: null,
      fanOutCandidates: gateCandidates,
    };
    const gateAnswer = moduleDecision(decideFanOutProgress(gateInput, detector));
    expect(gateAnswer).toEqual({
      kind: 'fan-out-progress',
      dispatchAttemptIds: [],
      collectAttemptIds: [],
      gateAttemptIds: ['attempt-0'],
      cancelAttemptIds: [],
      winnerAttemptId: null,
    });
    expect(nextLaneRunFanOutAction(bestOfNRecord(), facts({ state: 'gating', fanOutCandidates: gateCandidates }), NOW, detector)).toEqual(
      gateAnswer,
    );

    const winner = candidate({
      attemptId: 'attempt-winner',
      seatIndex: 0,
      phase: 'collected',
      dispatchResult: 'started',
      head12: HEAD,
      gate: 'passed',
      gatePassedAtIso: '2026-12-19T10:00:00.000Z',
    });
    const loser = candidate({
      attemptId: 'attempt-loser',
      seatIndex: 1,
      phase: 'cancelled',
      dispatchResult: 'started',
      cancellationCleanup: 'pending',
    });
    const winnerInput = {
      state: 'gating',
      tier: 1,
      round: 0,
      costCeilingReached: false,
      fanOut: 'best-of-n',
      fanOutN: 2,
      fanOutWinnerAttemptId: 'attempt-winner',
      fanOutCandidates: [winner, loser],
    };
    const winnerAnswer = moduleDecision(decideFanOutProgress(winnerInput, detector));
    expect(winnerAnswer).toEqual({
      kind: 'fan-out-progress',
      dispatchAttemptIds: [],
      collectAttemptIds: [],
      gateAttemptIds: [],
      cancelAttemptIds: ['attempt-loser'],
      waitReason: 'cancel-cleanup-pending',
      winnerAttemptId: 'attempt-winner',
    });
    expect(
      nextLaneRunFanOutAction(
        bestOfNRecord({ attemptIds: ['attempt-winner', 'attempt-loser'], fanOutWinnerAttemptId: 'attempt-winner' }),
        facts({ state: 'gating', fanOutCandidates: [winner, loser] }),
        NOW,
        detector,
      ),
    ).toEqual(winnerAnswer);
  });

  it('collects an ended candidate with gateTerminalFailed at most once per attempt and head while a sibling is live, and waits for the sibling instead', () => {
    const candidates = [
      candidate({
        attemptId: 'attempt-ended',
        seatIndex: 0,
        phase: 'ended',
        dispatchResult: 'started',
        head12: HEAD,
        gateTerminalFailed: true,
      }),
      candidate({ attemptId: 'attempt-live', seatIndex: 1, phase: 'running', dispatchResult: 'started' }),
    ];
    const rec = bestOfNRecord({ attemptIds: ['attempt-ended', 'attempt-live'] });

    expect(nextLaneRunFanOutAction(rec, facts({ state: 'collecting', fanOutCandidates: candidates }), NOW, detector)).toEqual({
      kind: 'fan-out-progress',
      dispatchAttemptIds: [],
      collectAttemptIds: ['attempt-ended'],
      gateAttemptIds: [],
      cancelAttemptIds: [],
      winnerAttemptId: null,
    });

    // The journal already holds the collected pair: the attempt is not collected twice.
    const collected = facts({
      state: 'collecting',
      fanOutCandidates: candidates,
      fanOutCollected: [`attempt-ended@${HEAD}`],
    });
    expect(nextLaneRunFanOutAction(rec, collected, NOW, detector)).toEqual({ kind: 'wait', reason: 'lane-running' });

    // The same attempt at another head is a different pair and is collected again.
    const otherHead = facts({
      state: 'collecting',
      fanOutCandidates: candidates,
      fanOutCollected: [`attempt-ended@ffffffffffff`],
    });
    expect(nextLaneRunFanOutAction(rec, otherHead, NOW, detector)).toMatchObject({
      kind: 'fan-out-progress',
      collectAttemptIds: ['attempt-ended'],
    });
  });

  it('gives the module each candidate with the declared keys only', () => {
    const plain = facts({ fanOutCandidates: [candidate({ attemptId: 'attempt-0' }), candidate({ attemptId: 'attempt-1', seatIndex: 1 })] });
    const wider = {
      ...plain,
      fanOutCandidates: (plain.fanOutCandidates ?? []).map((entry) => ({ ...entry, note: 'n'.repeat(1025) })),
    } as unknown as LaneRunFanOutFacts;
    const expected = nextLaneRunFanOutAction(bestOfNRecord(), plain, NOW, detector);

    expect(expected.kind).toBe('fan-out-progress');
    expect(nextLaneRunFanOutAction(bestOfNRecord(), wider, NOW, detector)).toEqual(expected);
  });

  it('passes gatePassedAtIso through unchanged', () => {
    const gatePassedAtIso = '2026-12-19T10:00:00.000Z';
    const candidates = [
      candidate({
        attemptId: 'attempt-b',
        seatIndex: 0,
        phase: 'collected',
        dispatchResult: 'started',
        head12: HEAD,
        gate: 'passed',
        gatePassedAtIso,
      }),
      candidate({
        attemptId: 'attempt-a',
        seatIndex: 1,
        phase: 'collected',
        dispatchResult: 'started',
        head12: HEAD,
        gate: 'passed',
        gatePassedAtIso,
      }),
    ];
    // The module accepts only the exact `toISOString` form, so a re-rendered
    // time would refuse the input instead of naming the winner.
    expect(
      nextLaneRunFanOutAction(bestOfNRecord(), facts({ state: 'gating', fanOutCandidates: candidates }), NOW, detector),
    ).toEqual({
      kind: 'fan-out-progress',
      dispatchAttemptIds: [],
      collectAttemptIds: [],
      gateAttemptIds: [],
      cancelAttemptIds: [],
      winnerAttemptId: 'attempt-a',
    });
  });

  it('returns a fan-out-wait decision and a fan-out-progress decision with waitReason unchanged', () => {
    const blocked = [
      candidate({ attemptId: 'attempt-0', seatIndex: 0, phase: 'blocked', dispatchResult: 'started' }),
      candidate({ attemptId: 'attempt-1', seatIndex: 1, phase: 'blocked', dispatchResult: 'started' }),
    ];
    expect(
      nextLaneRunFanOutAction(bestOfNRecord(), facts({ state: 'gating', fanOutCandidates: blocked }), NOW, detector),
    ).toEqual({ kind: 'fan-out-wait', reason: 'candidate-blocked' });

    const winner = candidate({
      attemptId: 'attempt-winner',
      seatIndex: 0,
      phase: 'collected',
      dispatchResult: 'started',
      head12: HEAD,
      gate: 'passed',
      gatePassedAtIso: '2026-12-19T10:00:00.000Z',
    });
    const loser = candidate({
      attemptId: 'attempt-loser',
      seatIndex: 1,
      phase: 'cancelled',
      dispatchResult: 'started',
      cancellationCleanup: 'pending',
    });
    expect(
      nextLaneRunFanOutAction(
        bestOfNRecord({ attemptIds: ['attempt-winner', 'attempt-loser'], fanOutWinnerAttemptId: 'attempt-winner' }),
        facts({ state: 'gating', fanOutCandidates: [winner, loser] }),
        NOW,
        detector,
      ),
    ).toEqual({
      kind: 'fan-out-progress',
      dispatchAttemptIds: [],
      collectAttemptIds: [],
      gateAttemptIds: [],
      cancelAttemptIds: ['attempt-loser'],
      waitReason: 'cancel-cleanup-pending',
      winnerAttemptId: 'attempt-winner',
    });
  });

  it('answers unknown-key, invalid-input and hostile-input as wait facts-inconsistent and names each through fanOutInconsistencyDetailOf', () => {
    const stray = { ...bestOfNRecord(), fanOutStall: { stalled: true } } as unknown as LaneRunRecord;
    expect(nextLaneRunFanOutAction(stray, facts(), NOW, detector)).toEqual(WAIT_INCONSISTENT);
    expect(fanOutInconsistencyDetailOf(stray, facts(), NOW, detector)).toBe('unknown-key');

    const withoutCandidates = facts();
    delete (withoutCandidates as { fanOutCandidates?: unknown }).fanOutCandidates;
    expect(nextLaneRunFanOutAction(bestOfNRecord(), withoutCandidates, NOW, detector)).toEqual(WAIT_INCONSISTENT);
    expect(fanOutInconsistencyDetailOf(bestOfNRecord(), withoutCandidates, NOW, detector)).toBe('invalid-input');

    const hostile = Object.defineProperty({ ...facts() }, 'fanOutCandidates', {
      get(): never {
        throw new Error('must not propagate');
      },
      enumerable: true,
      configurable: true,
    }) as LaneRunFanOutFacts;
    expect(nextLaneRunFanOutAction(bestOfNRecord(), hostile, NOW, detector)).toEqual(WAIT_INCONSISTENT);
    expect(fanOutInconsistencyDetailOf(bestOfNRecord(), hostile, NOW, detector)).toBe('hostile-input');

    // A run that is not refused has no detail.
    expect(fanOutInconsistencyDetailOf(bestOfNRecord(), facts(), NOW, detector)).toBeNull();
  });

  it('a missing isProxy detector waits facts-inconsistent', () => {
    expect(nextLaneRunFanOutAction(bestOfNRecord(), facts(), NOW, undefined as never)).toEqual(WAIT_INCONSISTENT);
    expect(nextLaneRunFanOutAction(bestOfNRecord(), facts(), NOW, 7 as never)).toEqual(WAIT_INCONSISTENT);
  });

  it('a hostile record or facts object (null, getter, Proxy, polluting key, throwing isProxy) waits facts-inconsistent without throwing', () => {
    expect(nextLaneRunFanOutAction(null as unknown as LaneRunRecord, facts(), NOW, detector)).toEqual(WAIT_INCONSISTENT);
    expect(nextLaneRunFanOutAction(bestOfNRecord(), null as unknown as LaneRunFanOutFacts, NOW, detector)).toEqual(WAIT_INCONSISTENT);

    let getterCalls = 0;
    const getter = Object.defineProperty({ ...facts() }, 'fanOutCandidates', {
      get(): never {
        getterCalls += 1;
        throw new Error('must not propagate');
      },
      enumerable: true,
      configurable: true,
    }) as LaneRunFanOutFacts;
    expect(nextLaneRunFanOutAction(bestOfNRecord(), getter, NOW, detector)).toEqual(WAIT_INCONSISTENT);
    expect(getterCalls).toBe(0);

    let traps = 0;
    const trapped = new Proxy({ ...facts() }, {
      get(): never {
        traps += 1;
        throw new Error('trap');
      },
      getOwnPropertyDescriptor(): never {
        traps += 1;
        throw new Error('trap');
      },
      ownKeys(): never {
        traps += 1;
        throw new Error('trap');
      },
    });
    expect(nextLaneRunFanOutAction(bestOfNRecord(), trapped, NOW, detector)).toEqual(WAIT_INCONSISTENT);
    expect(traps).toBe(0);

    const polluting = { ...facts() } as Record<string, unknown>;
    Object.defineProperty(polluting, 'constructor', {
      value: 'polluted',
      enumerable: true,
      configurable: true,
      writable: true,
    });
    expect(nextLaneRunFanOutAction(bestOfNRecord(), polluting as unknown as LaneRunFanOutFacts, NOW, detector)).toEqual(WAIT_INCONSISTENT);

    expect(
      nextLaneRunFanOutAction(bestOfNRecord(), facts(), NOW, () => {
        throw new Error('detector failed');
      }),
    ).toEqual(WAIT_INCONSISTENT);
  });

  it('a malformed fan-out field (undefined, a wrong primitive, a non-iterable, an array hole, a lying length, a polluting __proto__ key) waits facts-inconsistent', () => {
    expect(nextLaneRunFanOutAction(undefined as unknown as LaneRunRecord, facts(), NOW, detector)).toEqual(WAIT_INCONSISTENT);
    expect(nextLaneRunFanOutAction(bestOfNRecord(), undefined as unknown as LaneRunFanOutFacts, NOW, detector)).toEqual(WAIT_INCONSISTENT);

    // A wrong primitive where an array is declared.
    const wrongPrimitive = facts({ fanOutCandidates: 7 as never });
    expect(nextLaneRunFanOutAction(bestOfNRecord(), wrongPrimitive, NOW, detector)).toEqual(WAIT_INCONSISTENT);
    expect(fanOutInconsistencyDetailOf(bestOfNRecord(), wrongPrimitive, NOW, detector)).toBe('invalid-input');

    // A non-iterable where the collected list is declared.
    const nonIterable = facts({ fanOutCollected: 7 as never });
    expect(nextLaneRunFanOutAction(bestOfNRecord(), nonIterable, NOW, detector)).toEqual(WAIT_INCONSISTENT);
    expect(fanOutInconsistencyDetailOf(bestOfNRecord(), nonIterable, NOW, detector)).toBe('invalid-input');

    // Array holes.
    const holes = facts({ fanOutCollected: new Array(2) as never });
    expect(nextLaneRunFanOutAction(bestOfNRecord(), holes, NOW, detector)).toEqual(WAIT_INCONSISTENT);
    expect(fanOutInconsistencyDetailOf(bestOfNRecord(), holes, NOW, detector)).toBe('invalid-input');

    // An array-like with a lying length.
    const lying = facts({ fanOutCollected: { 0: `attempt-0@${HEAD}`, length: 2 ** 32 } as never });
    expect(nextLaneRunFanOutAction(bestOfNRecord(), lying, NOW, detector)).toEqual(WAIT_INCONSISTENT);
    expect(fanOutInconsistencyDetailOf(bestOfNRecord(), lying, NOW, detector)).toBe('invalid-input');

    // A polluting own key.
    const polluting = Object.defineProperty({ ...facts() }, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
      writable: true,
    }) as LaneRunFanOutFacts;
    expect(nextLaneRunFanOutAction(bestOfNRecord(), polluting, NOW, detector)).toEqual(WAIT_INCONSISTENT);
    expect(fanOutInconsistencyDetailOf(bestOfNRecord(), polluting, NOW, detector)).toBe('hostile-input');
  });
});
