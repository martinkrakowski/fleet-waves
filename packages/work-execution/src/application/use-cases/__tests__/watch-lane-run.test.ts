/**
 * Tests for WatchLaneRunUseCase (lane AW4B1A): every Refusals row of the brief
 * is pinned by a named test that builds the hostile input for real and
 * asserts the typed result — that the tail port was never called for a
 * refused request, that no getter or trap ever ran, and that no raw line,
 * path, host or internal error message ever reached a result.
 */

import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import type { LaneStreamTailPort, LaneStreamTailResult } from '../../ports/out/LaneStreamTailPort.out-port.js';
import type { WatchLaneRunRefusalReason } from '../../ports/in/WatchLaneRunPort.in-port.js';
import {
  DEFAULT_WATCH_MAX_CALLS_PER_WINDOW,
  DEFAULT_WATCH_WINDOW_MS,
  MAX_WATCH_BUDGET_RUNS,
  WatchLaneRunUseCase,
  type WatchLaneRunDependencies,
} from '../WatchLaneRunUseCase.use-case.js';

/** The Crockford base32 alphabet the lane run id pattern allows. */
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** A distinct, well-formed lane run id for `index`. */
function runId(index: number): string {
  let rest = index;
  let tail = '';
  for (let position = 0; position < 25; position += 1) {
    tail = CROCKFORD[rest % 32] + tail;
    rest = Math.floor(rest / 32);
  }
  return `run-0${tail}`;
}

/** The port answer of a healthy tail read. */
function okAnswer(lines: readonly string[] = []): LaneStreamTailResult {
  return { outcome: 'ok', lines, nextCursor: lines.length, eof: true };
}

/**
 * A use case over a recording tail port. `answer` is either the fixed answer
 * or a function of the request, so one test can answer differently per run.
 */
function makeUseCase(
  overrides: Partial<WatchLaneRunDependencies> = {},
  answer: unknown = okAnswer(),
): { useCase: WatchLaneRunUseCase; calls: unknown[] } {
  const calls: unknown[] = [];
  const streamTail = {
    async tailLaneStream(request: unknown): Promise<unknown> {
      calls.push(request);
      if (typeof answer === 'function') {
        return (answer as (request: unknown) => unknown)(request);
      }
      return answer;
    },
  } as unknown as LaneStreamTailPort;
  const deps = {
    streamTail,
    isProxy: types.isProxy,
    ...overrides,
  } as WatchLaneRunDependencies;
  return { useCase: new WatchLaneRunUseCase(deps), calls };
}

describe('WatchLaneRunUseCase', () => {
  it('tails redacted lines with nextCursor, eof, and redactedCount', async () => {
    const { useCase, calls } = makeUseCase(
      {},
      {
        outcome: 'ok',
        lines: [
          // Built from pieces so the source never holds a credential-shaped
          // literal the gate's secret scan would flag as a real leak.
          `export GITHUB=${['ghp_', 'abcdefghijklmnop0123456789'].join('')}`,
          'already [REDACTED:private-key-body]',
          'plain line',
        ],
        nextCursor: 42,
        eof: false,
      },
    );

    const result = await useCase.watchLaneRun({ runId: runId(1), cursor: 7 });

    expect(result).toEqual({
      outcome: 'ok',
      exitCode: 0,
      lines: [
        'export GITHUB=[REDACTED:github-token]',
        'already [REDACTED:private-key-body]',
        'plain line',
      ],
      nextCursor: 42,
      eof: false,
      redactedCount: 2,
    });
    expect(calls).toEqual([{ runId: runId(1), cursor: 7 }]);
  });

  it('evicts only the oldest run at 256 tracked runs', async () => {
    const { useCase } = makeUseCase({ maxCallsPerWindow: 1 }, okAnswer());
    const oldest = runId(0);
    const second = runId(1);

    expect((await useCase.watchLaneRun({ runId: oldest })).outcome).toBe('ok');
    expect((await useCase.watchLaneRun({ runId: second })).outcome).toBe('ok');
    // The tracked run is over its budget while its entry is alive.
    expect((await useCase.watchLaneRun({ runId: oldest })).outcome).toBe('budget-exhausted');

    for (let index = 2; index < MAX_WATCH_BUDGET_RUNS; index += 1) {
      expect((await useCase.watchLaneRun({ runId: runId(index) })).outcome).toBe('ok');
    }
    // One run past the bound: the oldest tracked run is evicted.
    expect((await useCase.watchLaneRun({ runId: runId(MAX_WATCH_BUDGET_RUNS) })).outcome).toBe('ok');

    // The second run kept its counter: only the oldest one was evicted.
    expect((await useCase.watchLaneRun({ runId: second })).outcome).toBe('budget-exhausted');
    // The evicted run is unknown to the budget again, so it is allowed once more.
    expect((await useCase.watchLaneRun({ runId: oldest })).outcome).toBe('ok');
  });

  it('does not let not-found runs evict a tracked run', async () => {
    const tracked = runId(500);
    const { useCase } = makeUseCase({ maxCallsPerWindow: 1 }, (request: unknown) => {
      const runIdOfRequest = (request as { runId: string }).runId;
      return runIdOfRequest === tracked ? okAnswer() : { outcome: 'not-found' };
    });

    expect((await useCase.watchLaneRun({ runId: tracked })).outcome).toBe('ok');
    expect((await useCase.watchLaneRun({ runId: tracked })).outcome).toBe('budget-exhausted');

    // Many ids that name no run: each one is answered not-found and must not
    // occupy a budget slot.
    for (let index = 0; index < MAX_WATCH_BUDGET_RUNS + 8; index += 1) {
      const result = await useCase.watchLaneRun({ runId: runId(1000 + index) });
      expect(result).toEqual({ outcome: 'not-found', exitCode: 1 });
    }

    // The tracked run's counter survived every invented id.
    expect((await useCase.watchLaneRun({ runId: tracked })).outcome).toBe('budget-exhausted');
  });

  it('restores a displaced counter when a not-found id arrives at capacity', async () => {
    const invented = runId(100_000);
    const { useCase } = makeUseCase({ maxCallsPerWindow: 1 }, (request: unknown) => {
      const runIdOfRequest = (request as { runId: string }).runId;
      return runIdOfRequest === invented ? { outcome: 'not-found' } : okAnswer();
    });

    // Fill the budget map to exactly MAX_WATCH_BUDGET_RUNS real runs, each at
    // its one-call budget, so the next new id arrives at capacity.
    for (let index = 0; index < MAX_WATCH_BUDGET_RUNS; index += 1) {
      expect((await useCase.watchLaneRun({ runId: runId(index) })).outcome).toBe('ok');
    }

    // A not-found id arriving at capacity displaces the oldest tracked run
    // (runId(0)) on its way in, then gives its own slot back. The displaced
    // counter must be restored, not lost.
    expect(await useCase.watchLaneRun({ runId: invented })).toEqual({
      outcome: 'not-found',
      exitCode: 1,
    });

    // The oldest run's counter survived the invented id.
    expect((await useCase.watchLaneRun({ runId: runId(0) })).outcome).toBe('budget-exhausted');
  });

  it('keeps the eviction order when a not-found id arrives at capacity', async () => {
    const invented = runId(100_000);
    const { useCase } = makeUseCase({ maxCallsPerWindow: 1 }, (request: unknown) => {
      const runIdOfRequest = (request as { runId: string }).runId;
      return runIdOfRequest === invented ? { outcome: 'not-found' } : okAnswer();
    });
    for (let index = 0; index < MAX_WATCH_BUDGET_RUNS; index += 1) {
      expect((await useCase.watchLaneRun({ runId: runId(index) })).outcome).toBe('ok');
    }
    expect((await useCase.watchLaneRun({ runId: invented })).outcome).toBe('not-found');

    // One real run past the bound evicts the oldest tracked run (runId(0)),
    // not the second one: the not-found arrival must not have moved runId(0)
    // to the newest position.
    expect((await useCase.watchLaneRun({ runId: runId(MAX_WATCH_BUDGET_RUNS) })).outcome).toBe('ok');
    expect((await useCase.watchLaneRun({ runId: runId(1) })).outcome).toBe('budget-exhausted');
    expect((await useCase.watchLaneRun({ runId: runId(0) })).outcome).toBe('ok');
  });

  it('never holds more than 256 runs when charges overtake a not-found request that is still in flight', async () => {
    const invented = runId(100_000);
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { useCase } = makeUseCase({ maxCallsPerWindow: 1 }, async (request: unknown) => {
      if ((request as { runId: string }).runId === invented) {
        await gate;
        return { outcome: 'not-found' };
      }
      return okAnswer();
    });
    for (let index = 0; index < MAX_WATCH_BUDGET_RUNS; index += 1) {
      expect((await useCase.watchLaneRun({ runId: runId(index) })).outcome).toBe('ok');
    }
    // The not-found request is in flight while 256 distinct runs are charged.
    const inFlight = useCase.watchLaneRun({ runId: invented });
    for (let index = 0; index < MAX_WATCH_BUDGET_RUNS; index += 1) {
      expect((await useCase.watchLaneRun({ runId: runId(2000 + index) })).outcome).toBe('ok');
    }
    release?.();
    expect(await inFlight).toEqual({ outcome: 'not-found', exitCode: 1 });
    const tracked = (useCase as unknown as { budget: Map<string, unknown> }).budget;
    expect(tracked.size).toBeLessThanOrEqual(MAX_WATCH_BUDGET_RUNS);
    expect(tracked.has(invented)).toBe(false);
  });

  it('counts calls in flight against the window, so concurrent calls cannot overshoot it', async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { useCase, calls } = makeUseCase({ maxCallsPerWindow: 1 }, async () => {
      await gate;
      return okAnswer();
    });
    const first = useCase.watchLaneRun({ runId: runId(7) });
    const second = await useCase.watchLaneRun({ runId: runId(7) });
    expect(second).toEqual({ outcome: 'budget-exhausted', exitCode: 1 });
    release?.();
    expect((await first).outcome).toBe('ok');
    expect(calls).toHaveLength(1);
  });

  it('maps not-found, cursor-expired, and unavailable tail results without treating unknown as success', async () => {
    const missing = makeUseCase({}, { outcome: 'not-found' });
    expect(await missing.useCase.watchLaneRun({ runId: runId(2) })).toEqual({
      outcome: 'not-found',
      exitCode: 1,
    });

    const expired = makeUseCase({}, { outcome: 'cursor-expired', earliestCursor: 12 });
    expect(await expired.useCase.watchLaneRun({ runId: runId(3) })).toEqual({
      outcome: 'cursor-expired',
      exitCode: 1,
      earliestCursor: 12,
    });

    for (const reason of ['unreadable', 'transport-error', 'timeout']) {
      const unavailable = makeUseCase({}, { outcome: 'unavailable', reason });
      expect(await unavailable.useCase.watchLaneRun({ runId: runId(4) })).toEqual({
        outcome: 'unavailable',
        exitCode: 1,
        reason,
      });
    }

    // An unknown variant is never an empty success.
    const unknown = makeUseCase({}, { outcome: 'partial' });
    expect(await unknown.useCase.watchLaneRun({ runId: runId(5) })).toEqual({
      outcome: 'unavailable',
      exitCode: 1,
      reason: 'unreadable',
    });

    // A throwing or rejecting port is a transport error, and its message
    // never reaches the result.
    const throwing = makeUseCase({}, () => {
      throw new Error('transport down: /srv/lane/log');
    });
    expect(await throwing.useCase.watchLaneRun({ runId: runId(6) })).toEqual({
      outcome: 'unavailable',
      exitCode: 1,
      reason: 'transport-error',
    });
  });

  it('enforces call budget and returns budget-exhausted without invoking streamTail', async () => {
    const { useCase, calls } = makeUseCase({ maxCallsPerWindow: 2 }, okAnswer());
    expect((await useCase.watchLaneRun({ runId: runId(7) })).outcome).toBe('ok');
    expect((await useCase.watchLaneRun({ runId: runId(7) })).outcome).toBe('ok');
    expect(await useCase.watchLaneRun({ runId: runId(7) })).toEqual({
      outcome: 'budget-exhausted',
      exitCode: 1,
    });
    expect(calls).toHaveLength(2);

    // A zero budget never reaches the port.
    const zero = makeUseCase({ maxCallsPerWindow: 0 }, okAnswer());
    expect(await zero.useCase.watchLaneRun({ runId: runId(8) })).toEqual({
      outcome: 'budget-exhausted',
      exitCode: 1,
    });
    expect(zero.calls).toHaveLength(0);

    // A broken clock never reaches the port either.
    for (const nowMs of [
      () => {
        throw new Error('no clock');
      },
      () => -1,
      () => Number.NaN,
      () => Number.POSITIVE_INFINITY,
    ]) {
      const broken = makeUseCase({ nowMs }, okAnswer());
      expect(await broken.useCase.watchLaneRun({ runId: runId(9) })).toEqual({
        outcome: 'budget-exhausted',
        exitCode: 1,
      });
      expect(broken.calls).toHaveLength(0);
    }

    // The window rolls over: after it, the run is allowed again.
    let clock = 1_000;
    const windowed = makeUseCase({ maxCallsPerWindow: 1, windowMs: 100, nowMs: () => clock }, okAnswer());
    expect((await windowed.useCase.watchLaneRun({ runId: runId(10) })).outcome).toBe('ok');
    expect((await windowed.useCase.watchLaneRun({ runId: runId(10) })).outcome).toBe('budget-exhausted');
    clock = 1_100;
    expect((await windowed.useCase.watchLaneRun({ runId: runId(10) })).outcome).toBe('ok');

    // The shipped defaults are the ones the contract names.
    let defaultClock = 2_000;
    const defaulted = makeUseCase({ maxCallsPerWindow: 1, nowMs: () => defaultClock }, okAnswer());
    expect((await defaulted.useCase.watchLaneRun({ runId: runId(11) })).outcome).toBe('ok');
    defaultClock = 2_000 + DEFAULT_WATCH_WINDOW_MS - 1;
    expect((await defaulted.useCase.watchLaneRun({ runId: runId(11) })).outcome).toBe('budget-exhausted');
    defaultClock = 2_000 + DEFAULT_WATCH_WINDOW_MS;
    expect((await defaulted.useCase.watchLaneRun({ runId: runId(11) })).outcome).toBe('ok');

    const defaultBudget = makeUseCase({}, okAnswer());
    for (let index = 0; index < DEFAULT_WATCH_MAX_CALLS_PER_WINDOW; index += 1) {
      expect((await defaultBudget.useCase.watchLaneRun({ runId: runId(12) })).outcome).toBe('ok');
    }
    expect(await defaultBudget.useCase.watchLaneRun({ runId: runId(12) })).toEqual({
      outcome: 'budget-exhausted',
      exitCode: 1,
    });
  });

  it('refuses null, undefined, wrong primitives, Proxies, throwing getters, prototype-polluting keys, extra path or host fields, and invalid detectors', async () => {
    const validRunId = runId(20);
    const revocable = Proxy.revocable({ runId: validRunId }, {});
    revocable.revoke();

    let getterRan = false;
    const throwingGetter = {
      get runId(): string {
        getterRan = true;
        throw new Error('no');
      },
    };

    const symbolKey = { runId: validRunId, [Symbol('hidden')]: 'x' };
    const hiddenKey = Object.defineProperty({ runId: validRunId }, 'cursor', {
      value: 5,
      enumerable: false,
    });
    const protoPolluting = Object.defineProperty({}, '__proto__', {
      value: 'polluted',
      enumerable: true,
      writable: true,
      configurable: true,
    });
    class LaneRun {
      readonly runId = validRunId;
    }

    const cases: { input: unknown; reason: WatchLaneRunRefusalReason }[] = [
      { input: null, reason: 'invalid-request' },
      { input: undefined, reason: 'invalid-request' },
      { input: 42, reason: 'invalid-request' },
      { input: 'run-0', reason: 'invalid-request' },
      { input: true, reason: 'invalid-request' },
      { input: [], reason: 'invalid-request' },
      { input: new Proxy({}, {}), reason: 'invalid-request' },
      { input: revocable.proxy, reason: 'invalid-request' },
      { input: throwingGetter, reason: 'invalid-request' },
      { input: symbolKey, reason: 'invalid-request' },
      { input: hiddenKey, reason: 'invalid-request' },
      { input: protoPolluting, reason: 'invalid-request' },
      { input: new LaneRun(), reason: 'invalid-request' },
      { input: { runId: validRunId, path: '/var/log/lane.log' }, reason: 'invalid-request' },
      { input: { runId: validRunId, host: 'lane-host.internal' }, reason: 'invalid-request' },
      { input: { runId: validRunId, rootDir: '/srv/fleet' }, reason: 'invalid-request' },
      { input: { runId: 'x'.repeat(300) }, reason: 'invalid-run-id' },
      { input: { runId: 'not-a-run-id' }, reason: 'invalid-run-id' },
      { input: { runId: validRunId, cursor: -1 }, reason: 'invalid-cursor' },
      { input: { runId: validRunId, cursor: 1.5 }, reason: 'invalid-cursor' },
      { input: { runId: validRunId, cursor: -0 }, reason: 'invalid-cursor' },
    ];

    for (const { input, reason } of cases) {
      const { useCase, calls } = makeUseCase({}, okAnswer());
      expect(await useCase.watchLaneRun(input)).toEqual({
        outcome: 'refused',
        exitCode: 1,
        reasonCode: reason,
      });
      expect(calls).toHaveLength(0);
    }
    // The hostile getter never ran, and the prototype was never polluted.
    expect(getterRan).toBe(false);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();

    // An absent, a non-function and a throwing detector are all
    // `invalid-detector`, and none of them reaches the port.
    const detectors: unknown[] = [
      undefined,
      'not-a-detector',
      42,
      () => {
        throw new Error('detector down');
      },
    ];
    for (const isProxy of detectors) {
      const { useCase, calls } = makeUseCase({ isProxy: isProxy as never }, okAnswer());
      expect(await useCase.watchLaneRun({ runId: validRunId })).toEqual({
        outcome: 'refused',
        exitCode: 1,
        reasonCode: 'invalid-detector',
      });
      expect(calls).toHaveLength(0);
    }

    // An unconfigured use case throws, so the composition answers 501.
    const unconfigured = new WatchLaneRunUseCase();
    await expect(unconfigured.watchLaneRun({ runId: validRunId })).rejects.toThrow(
      'Not implemented: WatchLaneRunUseCase',
    );
  });

  it('refuses hostile or oversized streamTail results including Proxies, sparse arrays, lying length, and invalid cursors as unavailable unreadable', async () => {
    const revocable = Proxy.revocable({ outcome: 'ok', lines: [], nextCursor: 0, eof: true }, {});
    revocable.revoke();

    let getterRan = false;
    const throwingGetter = {
      get outcome(): string {
        getterRan = true;
        throw new Error('no');
      },
    };

    const sparse: string[] = ['a'];
    sparse[2] = 'c';

    const hostile: unknown[] = [
      null,
      'ok',
      42,
      new Proxy({ outcome: 'ok', lines: [], nextCursor: 0, eof: true }, {}),
      throwingGetter,
      { outcome: 'ok', lines: sparse, nextCursor: 3, eof: false },
      { outcome: 'ok', lines: { 0: 'a', length: 3 }, nextCursor: 3, eof: false },
      { outcome: 'ok', lines: ['a'], nextCursor: -1, eof: false },
      { outcome: 'ok', lines: ['a'], nextCursor: 1.5, eof: false },
      { outcome: 'ok', lines: ['a'], nextCursor: -0, eof: false },
      { outcome: 'ok', lines: ['a'], nextCursor: 0, eof: 'yes' },
      { outcome: 'ok', lines: ['a', 42], nextCursor: 0, eof: true },
      { outcome: 'ok', lines: ['a'], nextCursor: 0 },
      { outcome: 'ok', lines: ['a'], nextCursor: 0, eof: true, extra: 1 },
      { outcome: 'partial', lines: [] },
      { outcome: 'unavailable', reason: 'weird' },
      { outcome: 'cursor-expired', earliestCursor: -1 },
      { outcome: 'not-found', extra: 1 },
      {
        outcome: 'ok',
        lines: Array.from({ length: 2_001 }, (_unused, index) => `line ${index}`),
        nextCursor: 2_001,
        eof: false,
      },
      { outcome: 'ok', lines: ['x'.repeat(16_385)], nextCursor: 1, eof: false },
    ];

    for (const answer of hostile) {
      const { useCase } = makeUseCase({}, answer);
      expect(await useCase.watchLaneRun({ runId: runId(30) })).toEqual({
        outcome: 'unavailable',
        exitCode: 1,
        reason: 'unreadable',
      });
    }
    // The hostile getter never ran.
    expect(getterRan).toBe(false);

    // A revoked proxy can never be delivered as a value: resolving the port's
    // promise touches it and rejects, so it fails closed as a transport error
    // and its message never reaches the result.
    const revoked = makeUseCase({}, revocable.proxy);
    expect(await revoked.useCase.watchLaneRun({ runId: runId(30) })).toEqual({
      outcome: 'unavailable',
      exitCode: 1,
      reason: 'transport-error',
    });
  });
});
