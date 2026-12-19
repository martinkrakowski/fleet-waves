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

import {
  FANOUT_CANDIDATE_SNAPSHOT_LIMITS,
  FANOUT_DECIDER_MAX_CANDIDATES,
  decideFanOutProgress,
  type FanOutCandidateFact,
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
