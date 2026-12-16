import { describe, expect, it } from 'vitest';

import {
  classifyOrphanReservations,
  MAX_ORPHAN_RESERVATION_SCAN,
  MAX_RUN_SCAN,
  type ClassifiedOrphanReservation,
  type OrphanReservationClassificationResult,
} from '../orphan-reservations.js';
import { CAPACITY_RELEASE_STATES } from '../value-objects/AttemptState.vo.js';
import { LANE_RUN_TERMINAL_STATES, type LaneRunStateValue } from '../value-objects/LaneRunState.vo.js';

const NOW = '2026-11-16T12:00:00.000Z';
const GRACE_MS = 5 * 60_000;

interface ReservationOverrides {
  id?: string;
  attemptId?: string;
  held?: unknown;
  reservedAtIso?: string;
  workOrderId?: unknown;
  hostName?: unknown;
  slotIndex?: unknown;
}

function reservation(overrides: ReservationOverrides = {}): Record<string, unknown> {
  return {
    id: overrides.id ?? 'res-1',
    attemptId: overrides.attemptId ?? 'att-1',
    hostId: 'local',
    slotIndex: overrides.slotIndex ?? 0,
    held: overrides.held ?? true,
    seatTool: null,
    workOrderId: overrides.workOrderId ?? 'wo-1',
    reservedAtIso: overrides.reservedAtIso ?? '2026-11-16T11:00:00.000Z',
    releasedAtIso: null,
  };
}

function run(runId: string, attemptIds: readonly string[], overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { runId, attemptIds: [...attemptIds], ...overrides };
}

function classify(
  reservations: readonly Record<string, unknown>[],
  runs: readonly Record<string, unknown>[],
  options: {
    runStates?: Map<string, LaneRunStateValue | 'unreadable'>;
    attemptsById?: Map<string, { state: string } | null | 'unreadable'>;
    nowIso?: string;
    graceMs?: number;
    releaseUnstartedNoAttempt?: boolean;
  } = {},
): OrphanReservationClassificationResult {
  return classifyOrphanReservations({
    reservations,
    runs,
    runStates: options.runStates ?? new Map(),
    attemptsById: options.attemptsById ?? new Map(),
    nowIso: options.nowIso ?? NOW,
    graceMs: options.graceMs ?? GRACE_MS,
    ...(options.releaseUnstartedNoAttempt === undefined ? {} : { releaseUnstartedNoAttempt: options.releaseUnstartedNoAttempt }),
  });
}

/** An input record that is valid except for the fields the caller overrides. */
function inputWith(overrides: Record<string, unknown>): never {
  return {
    reservations: [reservation({ id: 'res-ok', reservedAtIso: '2026-11-16T10:00:00.000Z' })],
    runs: [],
    runStates: new Map(),
    attemptsById: new Map(),
    nowIso: NOW,
    graceMs: GRACE_MS,
    ...overrides,
  } as never;
}

function ids(list: readonly ClassifiedOrphanReservation[]): string[] {
  return list.map((entry) => entry.reservationId);
}

/** The id of the reservation a classification result put in `bucket`. */
function bucketId(result: OrphanReservationClassificationResult, bucket: 'orphans' | 'reportOnly' | 'skipped' | 'unknown'): string | undefined {
  return result[bucket][0]?.reservationId;
}

describe('classifyOrphanReservations', () => {
  it('classifies a held reservation of a finished attempt on terminal runs as an orphan terminal-run', () => {
    const result = classify(
      [reservation({ id: 'res-a' })],
      [run('run-1', ['att-1'])],
      {
        runStates: new Map([['run-1', LANE_RUN_TERMINAL_STATES[0]]]),
        attemptsById: new Map([['att-1', { state: CAPACITY_RELEASE_STATES[0] }]]),
      },
    );
    expect(result.orphans).toHaveLength(1);
    expect(result.orphans[0]).toMatchObject({ reservationId: 'res-a', attemptId: 'att-1', reason: 'terminal-run' });
    expect(result.reportOnly).toHaveLength(0);
    expect(result.skipped).toHaveLength(0);
    expect(result.unknown).toHaveLength(0);
  });

  it('classifies every capacity-release state (ended, collected, cancelled) on terminal runs as an orphan', () => {
    for (const state of CAPACITY_RELEASE_STATES) {
      const result = classify(
        [reservation({ id: `res-${state}`, attemptId: 'att-1' })],
        [run('run-1', ['att-1'])],
        {
          runStates: new Map([['run-1', 'merged']]),
          attemptsById: new Map([['att-1', { state }]]),
        },
      );
      expect(result.orphans.map((entry) => entry.reason)).toEqual(['terminal-run']);
      expect(bucketId(result, 'orphans')).toBe(`res-${state}`);
    }
  });

  it('reports a no-run reservation past the grace as reportOnly and never as an orphan when the attempt is absent', () => {
    const result = classify([reservation({ id: 'res-nr', reservedAtIso: '2026-11-16T10:00:00.000Z' })], []);
    expect(result.reportOnly).toHaveLength(1);
    expect(result.reportOnly[0]).toMatchObject({ reservationId: 'res-nr', attemptId: 'att-1', reason: 'no-run-unstarted' });
    expect(result.orphans).toHaveLength(0);
  });

  it('reports a no-run reservation past the grace with an intent-recorded attempt as reportOnly, never an orphan', () => {
    const result = classify([reservation({ id: 'res-ir', reservedAtIso: '2026-11-16T10:00:00.000Z' })], [], {
      attemptsById: new Map([['att-1', { state: 'intent-recorded' }]]),
    });
    expect(result.reportOnly).toHaveLength(1);
    expect(result.reportOnly[0]?.reason).toBe('no-run-unstarted');
    expect(result.orphans).toHaveLength(0);
  });

  it('classifies a no-run reservation inside the grace as skipped within-grace, neither reported nor released', () => {
    const result = classify([reservation({ id: 'res-young', reservedAtIso: '2026-11-16T11:58:00.000Z' })], []);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]).toMatchObject({ reservationId: 'res-young', reason: 'within-grace' });
    expect(result.reportOnly).toHaveLength(0);
    expect(result.orphans).toHaveLength(0);
  });

  it('classifies a no-run reservation with an unparseable reservedAtIso as skipped within-grace', () => {
    const result = classify([reservation({ id: 'res-bad-time', reservedAtIso: 'not-a-time' })], []);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]?.reason).toBe('within-grace');
  });

  it('skips a no-run reservation whose attempt is live as attempt-live', () => {
    const result = classify([reservation({ id: 'res-live', reservedAtIso: '2026-11-16T10:00:00.000Z' })], [], {
      attemptsById: new Map([['att-1', { state: 'running' }]]),
    });
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]).toMatchObject({ reservationId: 'res-live', reason: 'attempt-live' });
    expect(result.reportOnly).toHaveLength(0);
    expect(result.orphans).toHaveLength(0);
  });

  it('skips reservations for live runs as live-run', () => {
    const result = classify([reservation({ id: 'res-live-run' })], [run('run-1', ['att-1'])], {
      runStates: new Map([['run-1', 'running']]),
      attemptsById: new Map([['att-1', { state: 'ended' }]]),
    });
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]).toMatchObject({ reservationId: 'res-live-run', reason: 'live-run' });
    expect(result.orphans).toHaveLength(0);
  });

  it('CB39: releases the reservation of a parked run whose attempt is finished as parked-run', () => {
    for (const attempt of [
      { state: 'ended', completionReceipt: { authoritative: true } },
      { state: 'collected' },
      { state: 'cancelled' },
    ]) {
      const result = classify([reservation({ id: 'res-parked' })], [run('run-1', ['att-1'])], {
        runStates: new Map([['run-1', 'parked']]),
        attemptsById: new Map([['att-1', attempt]]),
      });
      expect(result.orphans.map((entry) => [entry.reservationId, entry.reason])).toEqual([['res-parked', 'parked-run']]);
      expect(result.skipped).toHaveLength(0);
    }
  });

  it('CB39: an ended attempt frees a parked run\'s slot only with an authoritative completion receipt', () => {
    for (const completionReceipt of [undefined, null, {}, { authoritative: false }, { authoritative: 'true' }]) {
      const result = classify([reservation({ id: 'res-parked' })], [run('run-1', ['att-1'])], {
        runStates: new Map([['run-1', 'parked']]),
        attemptsById: new Map([['att-1', { state: 'ended', completionReceipt }]]),
      });
      expect(result.orphans).toHaveLength(0);
      expect(result.skipped[0]?.reason).toBe('attempt-live');
    }
    // A terminal run keeps the plain rule: ended releases it.
    const terminal = classify([reservation({ id: 'res-t' })], [run('run-1', ['att-1'])], {
      runStates: new Map([['run-1', 'stopped']]),
      attemptsById: new Map([['att-1', { state: 'ended' }]]),
    });
    expect(terminal.orphans[0]?.reason).toBe('terminal-run');
  });

  it('CB39: keeps the reservation of a parked run whose attempt may still be live', () => {
    for (const attemptState of ['intent-recorded', 'dispatching', 'running', 'reconciling', 'blocked']) {
      const result = classify([reservation({ id: 'res-parked' })], [run('run-1', ['att-1'])], {
        runStates: new Map([['run-1', 'parked']]),
        attemptsById: new Map([['att-1', { state: attemptState }]]),
      });
      expect(result.orphans).toHaveLength(0);
      expect(result.skipped[0]?.reason).toBe('attempt-live');
    }
  });

  it('CB39: a parked run and a live run listing one attempt keep the reservation; an unreadable park state is unknown', () => {
    const mixed = classify([reservation({ id: 'res-mixed' })], [run('run-1', ['att-1']), run('run-2', ['att-1'])], {
      runStates: new Map([['run-1', 'parked'], ['run-2', 'fixing']]),
      attemptsById: new Map([['att-1', { state: 'collected' }]]),
    });
    expect(mixed.orphans).toHaveLength(0);
    expect(mixed.skipped[0]?.reason).toBe('live-run');
    const unreadable = classify([reservation({ id: 'res-u' })], [run('run-1', ['att-1'])], {
      runStates: new Map([['run-1', 'unreadable']]),
      attemptsById: new Map([['att-1', { state: 'collected' }]]),
    });
    expect(unreadable.orphans).toHaveLength(0);
    expect(unreadable.unknown[0]?.reason).toBe('run-state-unknown');
  });

  it('skips a terminal-run reservation whose attempt is not in a capacity-release state as attempt-live', () => {
    const result = classify([reservation({ id: 'res-blocked' })], [run('run-1', ['att-1'])], {
      runStates: new Map([['run-1', 'stopped']]),
      attemptsById: new Map([['att-1', { state: 'running' }]]),
    });
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]).toMatchObject({ reservationId: 'res-blocked', reason: 'attempt-live' });
    expect(result.orphans).toHaveLength(0);
  });

  it('classifies unreadable run journal as unknown run-state-unknown, never an orphan', () => {
    const result = classify([reservation({ id: 'res-uj' })], [run('run-1', ['att-1'])], {
      runStates: new Map([['run-1', 'unreadable']]),
      attemptsById: new Map([['att-1', { state: 'ended' }]]),
    });
    expect(result.unknown).toHaveLength(1);
    expect(result.unknown[0]).toMatchObject({ reservationId: 'res-uj', reason: 'run-state-unknown' });
    expect(result.orphans).toHaveLength(0);
  });

  it('classifies a run state missing from the caller map as unknown run-state-unknown', () => {
    const result = classify([reservation({ id: 'res-missing-state' })], [run('run-1', ['att-1'])], {
      runStates: new Map(),
      attemptsById: new Map([['att-1', { state: 'ended' }]]),
    });
    expect(result.unknown[0]?.reason).toBe('run-state-unknown');
  });

  it('classifies unreadable attempt as unknown attempt-unreadable, never an orphan', () => {
    const result = classify([reservation({ id: 'res-ua' })], [run('run-1', ['att-1'])], {
      runStates: new Map([['run-1', 'merged']]),
      attemptsById: new Map([['att-1', 'unreadable']]),
    });
    expect(result.unknown).toHaveLength(1);
    expect(result.unknown[0]).toMatchObject({ reservationId: 'res-ua', reason: 'attempt-unreadable' });
    expect(result.orphans).toHaveLength(0);
  });

  it('classifies an absent attempt on terminal runs as unknown attempt-unreadable, never an orphan', () => {
    const result = classify([reservation({ id: 'res-absent' })], [run('run-1', ['att-1'])], {
      runStates: new Map([['run-1', 'merged']]),
      attemptsById: new Map(),
    });
    expect(result.unknown[0]).toMatchObject({ reservationId: 'res-absent', reason: 'attempt-unreadable' });
    expect(result.orphans).toHaveLength(0);
  });

  it('classifies a no-run reservation past the grace with an unreadable attempt as unknown attempt-unreadable', () => {
    const result = classify([reservation({ id: 'res-ua2', reservedAtIso: '2026-11-16T10:00:00.000Z' })], [], {
      attemptsById: new Map([['att-1', 'unreadable']]),
    });
    expect(result.unknown[0]?.reason).toBe('attempt-unreadable');
    expect(result.reportOnly).toHaveLength(0);
  });

  it('supports a plain record for attemptsById with the unreadable sentinel', () => {
    const result = classifyOrphanReservations({
      reservations: [reservation({ id: 'res-plain' })],
      runs: [run('run-1', ['att-1'])],
      runStates: new Map([['run-1', 'merged']]),
      attemptsById: { 'att-1': 'unreadable' },
      nowIso: NOW,
      graceMs: GRACE_MS,
    });
    expect(result.unknown[0]?.reason).toBe('attempt-unreadable');
  });

  it('ignores reservations where held is not true', () => {
    const result = classify([reservation({ id: 'res-unheld', held: false })], []);
    expect(result.orphans).toHaveLength(0);
    expect(result.reportOnly).toHaveLength(0);
    expect(result.skipped).toHaveLength(0);
    expect(result.unknown).toHaveLength(0);
  });

  it('sorts each bucket by reservation id in code-unit order', () => {
    const result = classify(
      [
        reservation({ id: 'res-b', attemptId: 'att-b' }),
        reservation({ id: 'res-a', attemptId: 'att-a' }),
        reservation({ id: 'res-A', attemptId: 'att-A' }),
      ],
      [],
    );
    expect(ids(result.reportOnly)).toEqual(['res-A', 'res-a', 'res-b']);
  });

  it('handles hostile inputs and malformed reservations without throwing: null and undefined arrays', () => {
    for (const reservations of [null, undefined]) {
      const result = classifyOrphanReservations({
        reservations,
        runs: [],
        runStates: new Map(),
        attemptsById: new Map(),
        nowIso: NOW,
        graceMs: GRACE_MS,
      });
      expect(result.orphans).toHaveLength(0);
    }
    for (const runs of [null, undefined]) {
      const result = classifyOrphanReservations({
        reservations: [reservation()],
        runs,
        runStates: new Map(),
        attemptsById: new Map(),
        nowIso: NOW,
        graceMs: GRACE_MS,
      });
      // Absent runs say nothing about listings: unknown, never reported or released.
      expect(result.reportOnly).toHaveLength(0);
      expect(result.unknown.map((entry) => entry.reason)).toEqual(['run-state-unknown']);
    }
  });

  it('handles hostile inputs and malformed reservations without throwing: a non-array where an array is declared', () => {
    for (const reservations of ['nope', 42, {}]) {
      const result = classifyOrphanReservations({
        reservations: reservations as unknown as readonly unknown[],
        runs: [],
        runStates: new Map(),
        attemptsById: new Map(),
        nowIso: NOW,
        graceMs: GRACE_MS,
      });
      expect(result).toEqual({ orphans: [], reportOnly: [], skipped: [], unknown: [] });
    }
    // A non-array where the runs are declared hides every listing: a held
    // reservation past the grace is unknown run-state-unknown, never reported.
    for (const runs of ['nope', 42, {}, null, undefined]) {
      const result = classifyOrphanReservations({
        reservations: [reservation({ id: 'res-a' })],
        runs: runs as unknown as readonly unknown[],
        runStates: new Map(),
        attemptsById: new Map(),
        nowIso: NOW,
        graceMs: GRACE_MS,
      });
      expect(result.unknown.map((entry) => [entry.reservationId, entry.reason])).toEqual([['res-a', 'run-state-unknown']]);
      expect(result.reportOnly).toHaveLength(0);
      expect(result.orphans).toHaveLength(0);
    }
  });

  it('handles hostile inputs and malformed reservations without throwing: a revoked Proxy where an array is declared', () => {
    const { proxy, revoke } = Proxy.revocable([reservation({ id: 'res-revoked' })], {});
    revoke();
    // `Array.isArray` on a revoked Proxy throws; the classifier must not
    // escape and must not read it as "no reservations": the read failed, so
    // it is one malformed-reservation unknown entry and nothing is released.
    const result = classifyOrphanReservations({
      reservations: proxy as unknown as readonly unknown[],
      runs: [],
      runStates: new Map(),
      attemptsById: new Map(),
      nowIso: NOW,
      graceMs: GRACE_MS,
    });
    expect(result.orphans).toHaveLength(0);
    expect(result.reportOnly).toHaveLength(0);
    expect(result.skipped).toHaveLength(0);
    expect(result.unknown.map((entry) => [entry.reservationId, entry.reason])).toEqual([
      ['malformed-reservations', 'malformed-reservation'],
    ]);
    // The same revoked Proxy where the runs are declared is read the same way.
    const runsResult = classifyOrphanReservations({
      reservations: [reservation({ id: 'res-ok' })],
      runs: proxy as unknown as readonly unknown[],
      runStates: new Map(),
      attemptsById: new Map(),
      nowIso: NOW,
      graceMs: GRACE_MS,
    });
    expect(runsResult.orphans).toHaveLength(0);
    // Unreadable runs may list the attempt: unknown, never reported or released.
    expect(runsResult.reportOnly).toHaveLength(0);
    expect(runsResult.unknown.map((entry) => [entry.reservationId, entry.reason])).toEqual([['res-ok', 'run-state-unknown']]);
  });

  it('handles hostile inputs and malformed reservations without throwing: traps that throw on element and map reads', () => {
    // An array-shaped Proxy that answers `length` but throws on element reads.
    const hostileArray = new Proxy([reservation({ id: 'res-trap' })], {
      get(target, prop) {
        if (prop === 'length') {
          return (target as unknown[]).length;
        }
        throw new Error('trap');
      },
    });
    const elementResult = classifyOrphanReservations({
      reservations: hostileArray as unknown as readonly unknown[],
      runs: [],
      runStates: new Map(),
      attemptsById: new Map(),
      nowIso: NOW,
      graceMs: GRACE_MS,
    });
    // The unreadable element is malformed with a fallback id, never released.
    expect(ids(elementResult.unknown)).toEqual(['malformed-0']);
    // The same Proxy where the runs are declared: every run element is unreadable, so nothing may be reported or released.
    const runsResult = classifyOrphanReservations({
      reservations: [reservation({ id: 'res-ok' })],
      runs: hostileArray as unknown as readonly unknown[],
      runStates: new Map(),
      attemptsById: new Map(),
      nowIso: NOW,
      graceMs: GRACE_MS,
    });
    expect(runsResult.orphans).toHaveLength(0);
    expect(runsResult.reportOnly).toHaveLength(0);
    expect(runsResult.unknown.map((entry) => [entry.reservationId, entry.reason])).toEqual([['res-ok', 'run-state-unknown']]);
    // A Map Proxy whose `get` throws: the run state is unreadable, so the
    // reservation is unknown run-state-unknown, never an orphan.
    const hostileStates = new Proxy(new Map([['run-1', LANE_RUN_TERMINAL_STATES[0]]]), {
      get(target, prop, receiver) {
        if (prop === 'get') {
          return () => {
            throw new Error('trap');
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as unknown as Map<string, LaneRunStateValue | 'unreadable'>;
    const statesResult = classify(
      [reservation({ id: 'res-states' })],
      [run('run-1', ['att-1'])],
      { runStates: hostileStates, attemptsById: new Map([['att-1', { state: CAPACITY_RELEASE_STATES[0] }]]) },
    );
    expect(ids(statesResult.unknown)).toEqual(['res-states']);
    expect(statesResult.unknown[0]?.reason).toBe('run-state-unknown');
    expect(statesResult.orphans).toHaveLength(0);
  });

  it('handles hostile inputs and malformed reservations without throwing: array holes', () => {
    const holes: unknown[] = new Array(3);
    holes[1] = reservation({ id: 'res-hole-ok' });
    const result = classifyOrphanReservations({
      reservations: holes,
      runs: [],
      runStates: new Map(),
      attemptsById: new Map(),
      nowIso: NOW,
      graceMs: GRACE_MS,
    });
    // The holes are classified malformed with deterministic fallback ids and never released.
    expect(ids(result.unknown)).toEqual(['malformed-0', 'malformed-2']);
    expect(result.reportOnly.map((entry) => entry.reservationId)).toEqual(['res-hole-ok']);
  });

  it('handles hostile inputs and malformed reservations without throwing: wrong primitive types', () => {
    const result = classifyOrphanReservations({
      reservations: ['a-string', 42, true, null] as unknown as readonly Record<string, unknown>[],
      runs: [],
      runStates: new Map(),
      attemptsById: new Map(),
      nowIso: NOW,
      graceMs: GRACE_MS,
    });
    expect(result.unknown.map((entry) => entry.reason)).toEqual([
      'malformed-reservation',
      'malformed-reservation',
      'malformed-reservation',
      'malformed-reservation',
    ]);
    expect(result.orphans).toHaveLength(0);
  });

  it('classifies a held reservation with a missing or invalid id, attemptId or reservedAtIso as unknown malformed-reservation', () => {
    const result = classify(
      [
        reservation({ id: 'res-no-attempt', attemptId: '' }),
        reservation({ id: 'res-no-time', reservedAtIso: '' }),
        { id: 'res-not-held-shaped', attemptId: 'att-1', held: 'yes', reservedAtIso: NOW },
      ],
      [],
    );
    expect(result.unknown.map((entry) => entry.reason)).toEqual([
      'malformed-reservation',
      'malformed-reservation',
      'malformed-reservation',
    ]);
    expect(result.orphans).toHaveLength(0);
  });

  it('handles hostile inputs and malformed reservations without throwing: throwing getters and a Proxy with throwing traps', () => {
    const throwingGetter = {
      get id(): string {
        throw new Error('boom');
      },
      attemptId: 'att-1',
      held: true,
      reservedAtIso: NOW,
    };
    const hostileProxy = new Proxy(
      { id: 'res-proxy', attemptId: 'att-1', held: true, reservedAtIso: NOW },
      {
        get(target, key) {
          if (key === 'id' || key === 'held') {
            throw new Error('trap');
          }
          return Reflect.get(target, key);
        },
        ownKeys() {
          throw new Error('trap');
        },
      },
    );
    const result = classifyOrphanReservations({
      reservations: [throwingGetter, hostileProxy, reservation({ id: 'res-after-hostile' })],
      runs: [],
      runStates: new Map(),
      attemptsById: new Map(),
      nowIso: NOW,
      graceMs: GRACE_MS,
    });
    // The hostile elements are malformed (never released) and the well-formed one after them still classifies.
    expect(result.unknown.map((entry) => entry.reason)).toEqual(['malformed-reservation', 'malformed-reservation']);
    expect(result.reportOnly.map((entry) => entry.reservationId)).toEqual(['res-after-hostile']);
  });

  it('handles hostile inputs and malformed reservations without throwing: prototype-polluting own keys', () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const hostile: Record<string, unknown> = { id: 'res-evil', attemptId: 'att-1', held: true, reservedAtIso: NOW };
      Object.defineProperty(hostile, key, { value: {}, enumerable: true, configurable: true });
      const result = classify([hostile], []);
      expect(result.unknown.map((entry) => entry.reason)).toEqual(['malformed-reservation']);
      expect(result.orphans).toHaveLength(0);
    }
  });

  it('handles hostile inputs and malformed reservations without throwing: a lying or enormous length', () => {
    const lying: Record<string, unknown>[] = [reservation({ id: 'res-lying' })];
    Object.defineProperty(lying, 'length', { value: 2 ** 32 - 1 });
    const result = classifyOrphanReservations({
      reservations: lying,
      runs: [],
      runStates: new Map(),
      attemptsById: new Map(),
      nowIso: NOW,
      graceMs: GRACE_MS,
    });
    // Bounded: nothing loops forever, and the lying enormous length truncates
    // the sweep, so nothing is reportOnly. The one readable record is
    // fail-closed `run-state-unknown`; the holes past index 0 read as
    // `malformed-reservation`.
    expect(result.reportOnly).toHaveLength(0);
    expect(result.unknown.filter((entry) => entry.reservationId === 'res-lying')).toEqual([
      expect.objectContaining({ reservationId: 'res-lying', reason: 'run-state-unknown' }),
    ]);
    expect(result.unknown.every((entry) => entry.reason === 'run-state-unknown' || entry.reason === 'malformed-reservation')).toBe(true);
    expect(result.unknown).toHaveLength(MAX_ORPHAN_RESERVATION_SCAN);

    const huge: unknown[] = new Array(MAX_ORPHAN_RESERVATION_SCAN + 5_000);
    for (let index = 0; index < huge.length; index += 1) {
      huge[index] = reservation({ id: `res-huge-${index}`, reservedAtIso: '2026-11-16T10:00:00.000Z' });
    }
    const bounded = classifyOrphanReservations({
      reservations: huge,
      runs: [],
      runStates: new Map(),
      attemptsById: new Map(),
      nowIso: NOW,
      graceMs: GRACE_MS,
    });
    // Past MAX_ORPHAN_RESERVATION_SCAN the rest is ignored, never classified
    // or released — and the truncated sweep is incomplete, so even the
    // scanned head is fail-closed `unknown`, never reportOnly and never
    // releasable.
    expect(bounded.reportOnly).toHaveLength(0);
    expect(bounded.orphans).toHaveLength(0);
    expect(bounded.skipped).toHaveLength(0);
    expect(bounded.unknown).toHaveLength(MAX_ORPHAN_RESERVATION_SCAN);
    expect(
      bounded.unknown.every((entry) => entry.reason === 'run-state-unknown' && entry.attemptId === 'att-1'),
    ).toBe(true);
  });

  it('marks the sweep incomplete and never releases when reservations exceed the scan cap', () => {
    // att-1 is unlisted, past grace, and the caller opted into releasing
    // no-attempt reservations: without the cap the reservation would be an
    // orphan. Truncating the listing must fail closed instead.
    const oversized: unknown[] = Array.from(
      { length: MAX_ORPHAN_RESERVATION_SCAN + 1 },
      (_, index) => reservation({ id: `res-over-${index}`, reservedAtIso: '2026-11-16T10:00:00.000Z' }),
    );
    const result = classifyOrphanReservations({
      reservations: oversized,
      runs: [],
      runStates: new Map(),
      attemptsById: new Map(),
      nowIso: NOW,
      graceMs: GRACE_MS,
      releaseUnstartedNoAttempt: true,
    });
    expect(result.orphans).toHaveLength(0);
    expect(result.unknown).toHaveLength(MAX_ORPHAN_RESERVATION_SCAN);
    expect(result.unknown.every((entry) => entry.reason === 'run-state-unknown')).toBe(true);
  });

  it('reads the first MAX_RUN_SCAN runs by index, drops the rest, and marks the sweep incomplete', () => {
    // Runs 0..MAX_RUN_SCAN-1 are read; the live run listing att-1 sits at index MAX_RUN_SCAN and is dropped.
    const runs: unknown[] = [];
    for (let index = 0; index < MAX_RUN_SCAN; index += 1) {
      runs.push(run(`run-${index}`, [`other-${index}`]));
    }
    runs.push(run('run-live', ['att-1']));
    const attemptsById = new Map([['att-1', { state: 'ended' }]]);
    const result = classifyOrphanReservations({
      reservations: [reservation({ id: 'res-a' })],
      runs,
      runStates: new Map([['run-live', 'gating']]),
      attemptsById,
      nowIso: NOW,
      graceMs: GRACE_MS,
    });
    // The attempt looks unlisted, but the dropped tail may list it: never reportOnly, never released.
    expect(result.reportOnly).toHaveLength(0);
    expect(result.orphans).toHaveLength(0);
    expect(result.unknown.map((entry) => [entry.reservationId, entry.reason])).toEqual([['res-a', 'run-state-unknown']]);

    // A run beyond the cap that lists the attempt cannot turn a terminal visible listing into a release.
    const terminalThenDropped: unknown[] = [run('run-terminal', ['att-1'])];
    while (terminalThenDropped.length < MAX_RUN_SCAN) {
      terminalThenDropped.push(run(`filler-${terminalThenDropped.length}`, ['other']));
    }
    terminalThenDropped.push(run('run-live', ['att-1']));
    const combined = classifyOrphanReservations({
      reservations: [reservation({ id: 'res-a' })],
      runs: terminalThenDropped,
      runStates: new Map<string, LaneRunStateValue | 'unreadable'>([
        ['run-terminal', LANE_RUN_TERMINAL_STATES[0]],
        ['run-live', 'gating'],
      ]),
      attemptsById,
      nowIso: NOW,
      graceMs: GRACE_MS,
    });
    expect(combined.orphans).toHaveLength(0);
    expect(combined.unknown.map((entry) => entry.reason)).toEqual(['run-state-unknown']);
  });

  it('never releases on a terminal visible listing when another run list is non-array, holey, malformed or a bad element', () => {
    const holey: unknown[] = new Array(2);
    holey[0] = 'other';
    const hostileRuns: readonly (readonly [string, unknown])[] = [
      ['non-array attemptIds', { runId: 'run-x', attemptIds: 'att-1' }],
      ['missing attemptIds', { runId: 'run-x' }],
      ['holey attemptIds', { runId: 'run-x', attemptIds: holey }],
      ['a non-plain run element', 'not-a-run'],
      ['a null run element', null],
    ];
    for (const [name, hostile] of hostileRuns) {
      const result = classifyOrphanReservations({
        reservations: [reservation({ id: 'res-a' })],
        runs: [run('run-terminal', ['att-1']), hostile],
        runStates: new Map([['run-terminal', LANE_RUN_TERMINAL_STATES[0]]]),
        attemptsById: new Map([['att-1', { state: 'ended' }]]),
        nowIso: NOW,
        graceMs: GRACE_MS,
      });
      expect(result.orphans, name).toHaveLength(0);
      expect(result.unknown.map((entry) => [entry.reservationId, entry.reason]), name).toEqual([['res-a', 'run-state-unknown']]);
    }
    // Control: with every run readable the same reservation is an orphan.
    const control = classify([reservation({ id: 'res-a' })], [run('run-terminal', ['att-1'])], {
      runStates: new Map([['run-terminal', LANE_RUN_TERMINAL_STATES[0]]]),
      attemptsById: new Map([['att-1', { state: 'ended' }]]),
    });
    expect(ids(control.orphans)).toEqual(['res-a']);
  });

  it('treats a non-finite or negative graceMs as within-grace for every no-run reservation', () => {
    for (const graceMs of [Number.NaN, -1, Number.POSITIVE_INFINITY]) {
      const result = classifyOrphanReservations({
        reservations: [reservation({ id: 'res-grace', reservedAtIso: '2020-01-01T00:00:00.000Z' })],
        runs: [],
        runStates: new Map(),
        attemptsById: new Map(),
        nowIso: NOW,
        graceMs,
      });
      expect(result.skipped[0]?.reason).toBe('within-grace');
      expect(result.reportOnly).toHaveLength(0);
    }
  });

  it('releases on a terminal run only through the whole rule: terminal runs, capacity-release attempt', () => {
    // A non-terminal attempt on a terminal run and a terminal attempt on a
    // non-terminal run are both skipped; only the full conjunction releases.
    const nonTerminalAttempt = classify([reservation({ id: 'res-1' })], [run('run-1', ['att-1'])], {
      runStates: new Map([['run-1', 'merged']]),
      attemptsById: new Map([['att-1', { state: 'blocked' }]]),
    });
    expect(nonTerminalAttempt.orphans).toHaveLength(0);
    expect(nonTerminalAttempt.skipped[0]?.reason).toBe('attempt-live');

    const nonTerminalRun = classify([reservation({ id: 'res-2' })], [run('run-1', ['att-1'])], {
      runStates: new Map([['run-1', 'gating']]),
      attemptsById: new Map([['att-1', { state: 'collected' }]]),
    });
    expect(nonTerminalRun.orphans).toHaveLength(0);
    expect(nonTerminalRun.skipped[0]?.reason).toBe('live-run');

    const both = classify([reservation({ id: 'res-3' })], [run('run-1', ['att-1'])], {
      runStates: new Map([['run-1', 'stopped']]),
      attemptsById: new Map([['att-1', { state: 'cancelled' }]]),
    });
    expect(both.orphans).toHaveLength(1);
    expect(both.orphans[0]?.reason).toBe('terminal-run');
  });

  describe('untrusted run attempt lists and keyed attempt lookups', () => {
    const hostileAttemptLists: readonly (readonly [string, () => unknown])[] = [
      [
        'a revoked Proxy',
        () => {
          const { proxy, revoke } = Proxy.revocable(['att-1'], {});
          revoke();
          return proxy;
        },
      ],
      [
        'an array Proxy whose element getter throws',
        () =>
          new Proxy(['att-1'], {
            get(target, prop, receiver) {
              if (prop === 'length') {
                return 1;
              }
              if (prop === '0') {
                throw new Error('trap');
              }
              return Reflect.get(target, prop, receiver);
            },
          }),
      ],
      [
        'an array whose length getter throws',
        () =>
          new Proxy(['att-1'], {
            get(target, prop, receiver) {
              if (prop === 'length') {
                throw new Error('trap');
              }
              return Reflect.get(target, prop, receiver);
            },
          }),
      ],
    ];

    it.each(hostileAttemptLists)(
      'never releases when a run attempt list is %s, and still classifies the other reservations',
      (_name, makeList) => {
        const hostileRun = { runId: 'run-hostile', attemptIds: makeList() };
        const result = classify(
          [
            reservation({ id: 'res-a', attemptId: 'att-1' }),
            reservation({ id: 'res-b', attemptId: 'att-2' }),
            reservation({ id: 'res-c', attemptId: 'att-3' }),
            { held: true, attemptId: 'att-4' },
          ],
          [hostileRun, run('run-2', ['att-2']), run('run-3', ['att-3'])],
          {
            runStates: new Map<string, LaneRunStateValue | 'unreadable'>([
              ['run-2', LANE_RUN_TERMINAL_STATES[0]],
              ['run-3', 'gating'],
            ]),
            attemptsById: new Map([
              ['att-1', { state: 'ended' }],
              ['att-2', { state: 'ended' }],
            ]),
          },
        );
        expect(result.orphans).toHaveLength(0);
        expect(result.reportOnly).toHaveLength(0);
        // The unreadable run may list att-1 and att-2: both are unknown, never released.
        expect(result.unknown.map((entry) => [entry.reservationId, entry.reason])).toEqual([
          ['malformed-3', 'malformed-reservation'],
          ['res-a', 'run-state-unknown'],
          ['res-b', 'run-state-unknown'],
        ]);
        // A reservation on a readable live run is still classified.
        expect(result.skipped.map((entry) => [entry.reservationId, entry.reason])).toEqual([['res-c', 'live-run']]);
      },
    );

    it('keeps the readable ids of a partly unreadable list and releases nothing it could hide', () => {
      const partly = new Proxy(['att-1', 'att-2'], {
        get(target, prop, receiver) {
          if (prop === '1') {
            throw new Error('trap');
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      const result = classify(
        [reservation({ id: 'res-a', attemptId: 'att-1' })],
        [{ runId: 'run-1', attemptIds: partly }],
        {
          runStates: new Map([['run-1', LANE_RUN_TERMINAL_STATES[0]]]),
          attemptsById: new Map([['att-1', { state: 'ended' }]]),
        },
      );
      expect(result.orphans).toHaveLength(0);
      expect(result.unknown.map((entry) => entry.reason)).toEqual(['run-state-unknown']);
    });

    it('does not read an inherited attempt entry from a plain record: unreadable, never an orphan', () => {
      const attempts = Object.create({ 'att-1': { state: 'ended' } }) as Record<string, unknown>;
      attempts['att-2'] = { state: 'ended' };
      const result = classifyOrphanReservations({
        reservations: [
          reservation({ id: 'res-a', attemptId: 'att-1' }),
          reservation({ id: 'res-b', attemptId: 'att-2' }),
        ],
        runs: [run('run-1', ['att-1', 'att-2'])],
        runStates: new Map([['run-1', LANE_RUN_TERMINAL_STATES[0]]]),
        attemptsById: attempts as never,
        nowIso: NOW,
        graceMs: GRACE_MS,
      });
      expect(result.unknown.map((entry) => [entry.reservationId, entry.reason])).toEqual([['res-a', 'attempt-unreadable']]);
      expect(ids(result.orphans)).toEqual(['res-b']);
    });

    it('does not read an accessor attempt entry from a plain record: unreadable, never an orphan', () => {
      let getterRan = false;
      const attempts: Record<string, unknown> = { 'att-2': { state: 'ended' } };
      Object.defineProperty(attempts, 'att-1', {
        enumerable: true,
        get() {
          getterRan = true;
          return { state: 'ended' };
        },
      });
      const result = classifyOrphanReservations({
        reservations: [
          reservation({ id: 'res-a', attemptId: 'att-1' }),
          reservation({ id: 'res-b', attemptId: 'att-2' }),
        ],
        runs: [run('run-1', ['att-1', 'att-2'])],
        runStates: new Map([['run-1', LANE_RUN_TERMINAL_STATES[0]]]),
        attemptsById: attempts as never,
        nowIso: NOW,
        graceMs: GRACE_MS,
      });
      expect(getterRan).toBe(false);
      expect(result.unknown.map((entry) => [entry.reservationId, entry.reason])).toEqual([['res-a', 'attempt-unreadable']]);
      expect(ids(result.orphans)).toEqual(['res-b']);
    });

    it('reads an inherited attempt entry as unreadable for a no-run reservation too, never reportOnly', () => {
      const attempts = Object.create({ 'att-1': { state: 'ended' } }) as Record<string, unknown>;
      const result = classifyOrphanReservations({
        reservations: [reservation({ id: 'res-a', attemptId: 'att-1' })],
        runs: [],
        runStates: new Map(),
        attemptsById: attempts as never,
        nowIso: NOW,
        graceMs: GRACE_MS,
      });
      expect(result.unknown.map((entry) => entry.reason)).toEqual(['attempt-unreadable']);
      expect(result.reportOnly).toHaveLength(0);
    });
  });
});

describe('classifyOrphanReservations releaseUnstartedNoAttempt', () => {
  const STALE = '2026-11-16T10:00:00.000Z';

  it('releases an unlisted reservation whose attempt is absent past the grace as an orphan no-run-no-attempt when releaseUnstartedNoAttempt is true', () => {
    // Both an explicit `null` and a gap in the attempts map read as an absent attempt.
    for (const attemptsById of [new Map([['att-1', null]]), new Map()]) {
      const result = classify([reservation({ id: 'res-a', reservedAtIso: STALE })], [], {
        attemptsById,
        releaseUnstartedNoAttempt: true,
      });
      expect(result.orphans).toEqual([
        {
          reservationId: 'res-a',
          attemptId: 'att-1',
          classification: 'orphan',
          reason: 'no-run-no-attempt',
          workOrderId: 'wo-1',
          hostName: null,
          slotIndex: 0,
          reservedAtIso: STALE,
        },
      ]);
      expect(result.reportOnly).toEqual([]);
      expect(result.skipped).toEqual([]);
      expect(result.unknown).toEqual([]);
    }
  });

  it('keeps unlisted no-attempt reservations in reportOnly when releaseUnstartedNoAttempt is false or omitted', () => {
    for (const releaseUnstartedNoAttempt of [false, undefined]) {
      const result = classify([reservation({ id: 'res-a', reservedAtIso: STALE })], [], { releaseUnstartedNoAttempt });
      expect(result.orphans).toEqual([]);
      expect(result.reportOnly.map((entry) => [entry.reservationId, entry.reason])).toEqual([['res-a', 'no-run-unstarted']]);
    }
    // Only the boolean `true` opts in: a truthy non-boolean does not.
    for (const truthy of ['true', 1, {}, []]) {
      const result = classifyOrphanReservations(inputWith({ releaseUnstartedNoAttempt: truthy }));
      expect(result.orphans, String(truthy)).toEqual([]);
      expect(result.reportOnly.map((entry) => entry.reason), String(truthy)).toEqual(['no-run-unstarted']);
    }
  });

  it('keeps no-attempt reservations younger than the grace window in skipped with within-grace', () => {
    for (const reservedAtIso of ['2026-11-16T11:58:00.000Z', 'not-a-time']) {
      const result = classify([reservation({ id: 'res-a', reservedAtIso })], [], { releaseUnstartedNoAttempt: true });
      expect(result.orphans, reservedAtIso).toEqual([]);
      expect(result.reportOnly, reservedAtIso).toEqual([]);
      expect(result.skipped.map((entry) => [entry.reservationId, entry.reason]), reservedAtIso).toEqual([['res-a', 'within-grace']]);
    }
    // A non-finite or negative graceMs puts everything within grace, flag or not.
    const noGrace = classify([reservation({ id: 'res-a', reservedAtIso: STALE })], [], { graceMs: -1, releaseUnstartedNoAttempt: true });
    expect(noGrace.orphans).toEqual([]);
    expect(noGrace.skipped.map((entry) => entry.reason)).toEqual(['within-grace']);
  });

  it('keeps intent-recorded reservations in reportOnly even when releaseUnstartedNoAttempt is true', () => {
    const result = classify([reservation({ id: 'res-a', reservedAtIso: STALE })], [], {
      attemptsById: new Map([['att-1', { state: 'intent-recorded' }]]),
      releaseUnstartedNoAttempt: true,
    });
    expect(result.orphans).toEqual([]);
    expect(result.reportOnly.map((entry) => [entry.reservationId, entry.reason])).toEqual([['res-a', 'no-run-unstarted']]);
  });

  it('keeps a live attempt in skipped with attempt-live and an unreadable attempt unknown even when releaseUnstartedNoAttempt is true', () => {
    const live = classify([reservation({ id: 'res-a', reservedAtIso: STALE })], [], {
      attemptsById: new Map([['att-1', { state: 'running' }]]),
      releaseUnstartedNoAttempt: true,
    });
    expect(live.orphans).toEqual([]);
    expect(live.skipped.map((entry) => [entry.reservationId, entry.reason])).toEqual([['res-a', 'attempt-live']]);

    const unreadable = classify([reservation({ id: 'res-a', reservedAtIso: STALE })], [], {
      attemptsById: new Map([['att-1', 'unreadable']]),
      releaseUnstartedNoAttempt: true,
    });
    expect(unreadable.orphans).toEqual([]);
    expect(unreadable.unknown.map((entry) => [entry.reservationId, entry.reason])).toEqual([['res-a', 'attempt-unreadable']]);
  });

  it('never releases unlisted no-attempt reservations when run listings are incomplete', () => {
    const holey: unknown[] = new Array(2);
    holey[0] = 'other';
    const tooManyIds = Array.from({ length: MAX_ORPHAN_RESERVATION_SCAN + 1 }, (_, index) => `other-${index}`);
    const tooManyRuns: unknown[] = Array.from({ length: MAX_RUN_SCAN + 1 }, (_, index) => run(`run-${index}`, [`other-${index}`]));
    const revoked = Proxy.revocable(['att-1'], {});
    revoked.revoke();
    const incomplete: readonly (readonly [string, unknown])[] = [
      ['runs is not an array', 'nope'],
      ['runs is null', null],
      ['runs is a revoked Proxy', revoked.proxy],
      ['runs exceeds the scan cap', tooManyRuns],
      ['a run is a hole', new Array(1)],
      ['a run is not a record', ['not-a-run']],
      ['a run has a throwing getter', [{ runId: 'run-x', get attemptIds(): string[] { throw new Error('boom'); } }]],
      ['a run has no attemptIds', [{ runId: 'run-x' }]],
      ['attemptIds is not an array', [{ runId: 'run-x', attemptIds: 'att-1' }]],
      ['attemptIds has a hole', [{ runId: 'run-x', attemptIds: holey }]],
      ['attemptIds exceeds the scan cap', [{ runId: 'run-x', attemptIds: tooManyIds }]],
    ];
    for (const [name, runs] of incomplete) {
      const result = classifyOrphanReservations(
        inputWith({
          reservations: [reservation({ id: 'res-a', reservedAtIso: STALE })],
          runs,
          releaseUnstartedNoAttempt: true,
        }),
      );
      expect(result.orphans, name).toEqual([]);
      expect(result.reportOnly, name).toEqual([]);
      expect(result.unknown.map((entry) => [entry.reservationId, entry.reason]), name).toEqual([['res-a', 'run-state-unknown']]);
    }
    // Control: with every listing readable and complete the same reservation is an orphan.
    const control = classify([reservation({ id: 'res-a', reservedAtIso: STALE })], [run('run-x', ['other'])], { releaseUnstartedNoAttempt: true });
    expect(ids(control.orphans)).toEqual(['res-a']);
  });

  it('never releases a reservation whose attempt a run lists, however the flag is set', () => {
    const result = classify([reservation({ id: 'res-a', reservedAtIso: STALE })], [run('run-1', ['att-1'])], {
      runStates: new Map([['run-1', 'running']]),
      attemptsById: new Map([['att-1', null]]),
      releaseUnstartedNoAttempt: true,
    });
    expect(result.orphans).toEqual([]);
    expect(result.skipped.map((entry) => entry.reason)).toEqual(['live-run']);

    // A terminal run listing an absent attempt stays unknown, as before.
    const terminal = classify([reservation({ id: 'res-b', reservedAtIso: STALE })], [run('run-1', ['att-1'])], {
      runStates: new Map([['run-1', LANE_RUN_TERMINAL_STATES[0]]]),
      attemptsById: new Map([['att-1', null]]),
      releaseUnstartedNoAttempt: true,
    });
    expect(terminal.orphans).toEqual([]);
    expect(terminal.unknown.map((entry) => entry.reason)).toEqual(['attempt-unreadable']);
  });
});

describe('classifyOrphanReservations hostile input', () => {
  it('returns empty buckets for null and undefined input without throwing', () => {
    for (const input of [null, undefined]) {
      expect(classifyOrphanReservations(input as never)).toEqual({ orphans: [], reportOnly: [], skipped: [], unknown: [] });
    }
    // Control: the same call with a real record classifies.
    expect(classifyOrphanReservations(inputWith({})).reportOnly.map((entry) => entry.reservationId)).toEqual(['res-ok']);
  });

  it('reports a Proxy with throwing traps on reservations as one malformed-reservation unknown entry, never empty buckets', () => {
    const lengthThrows = new Proxy([reservation({ id: 'res-a' })], {
      get(target, prop, receiver) {
        if (prop === 'length') {
          throw new Error('trap');
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const everyTrapThrows = new Proxy([reservation({ id: 'res-a' })], {
      get() {
        throw new Error('trap');
      },
      getOwnPropertyDescriptor() {
        throw new Error('trap');
      },
      ownKeys() {
        throw new Error('trap');
      },
    });
    const lengthNotANumber = new Proxy([reservation({ id: 'res-a' })], {
      get(target, prop, receiver) {
        return prop === 'length' ? '1' : Reflect.get(target, prop, receiver);
      },
    });
    const revoked = Proxy.revocable([reservation({ id: 'res-a' })], {});
    revoked.revoke();
    const hostile: readonly (readonly [string, unknown])[] = [
      ['a throwing length trap', lengthThrows],
      ['every trap throwing', everyTrapThrows],
      ['a non-number length', lengthNotANumber],
      ['a revoked Proxy', revoked.proxy],
    ];
    for (const [name, reservations] of hostile) {
      const result = classifyOrphanReservations(inputWith({ reservations }));
      expect(result.orphans, name).toEqual([]);
      expect(result.reportOnly, name).toEqual([]);
      expect(result.skipped, name).toEqual([]);
      expect(result.unknown.map((entry) => [entry.reservationId, entry.attemptId, entry.reason]), name).toEqual([
        ['malformed-reservations', '', 'malformed-reservation'],
      ]);
    }
    // A missing or plain non-array reservations value is NOT a failed read: it classifies nothing.
    for (const reservations of [undefined, null, 'nope', 42, {}, { length: 1, 0: reservation() }]) {
      expect(classifyOrphanReservations(inputWith({ reservations })), String(reservations)).toEqual({
        orphans: [],
        reportOnly: [],
        skipped: [],
        unknown: [],
      });
    }
  });

  it('never invokes a getter on the input and classifies it as one malformed-reservation unknown entry', () => {
    const invocations: string[] = [];
    const base = inputWith({});
    for (const key of ['reservations', 'runs', 'runStates', 'attemptsById', 'nowIso', 'graceMs', 'releaseUnstartedNoAttempt'] as const) {
      const input: Record<string, unknown> = { ...(base as Record<string, unknown>), releaseUnstartedNoAttempt: true };
      Object.defineProperty(input, key, {
        enumerable: true,
        configurable: true,
        get() {
          invocations.push(key);
          return (base as Record<string, unknown>)[key];
        },
      });
      const result = classifyOrphanReservations(input as never);
      expect(result.orphans, key).toEqual([]);
      expect(result.reportOnly, key).toEqual([]);
      expect(result.skipped, key).toEqual([]);
      expect(result.unknown.map((entry) => entry.reason), key).toEqual(['malformed-reservation']);
    }
    expect(invocations).toEqual([]);
  });

  it('never runs a property read on the input: a Proxy get trap is not called and the input classifies unknown', () => {
    let getTrapCalls = 0;
    const input = new Proxy(inputWith({}) as Record<string, unknown>, {
      get() {
        getTrapCalls += 1;
        throw new Error('trap');
      },
      ownKeys() {
        throw new Error('trap');
      },
    });
    const result = classifyOrphanReservations(input as never);
    expect(getTrapCalls).toBe(0);
    expect(result.orphans).toEqual([]);
    expect(result.unknown.map((entry) => entry.reason)).toEqual(['malformed-reservation']);

    const revoked = Proxy.revocable(inputWith({}) as Record<string, unknown>, {});
    revoked.revoke();
    const revokedResult = classifyOrphanReservations(revoked.proxy as never);
    expect(revokedResult.orphans).toEqual([]);
    expect(revokedResult.unknown.map((entry) => entry.reason)).toEqual(['malformed-reservation']);
  });

  it('classifies an input that is not a plain record, or that carries a forbidden own key, as unknown and never releases', () => {
    const forbidden = (key: string): unknown => {
      const input = inputWith({ releaseUnstartedNoAttempt: true }) as Record<string, unknown>;
      Object.defineProperty(input, key, { value: {}, enumerable: true, configurable: true });
      return input;
    };
    const bad: readonly (readonly [string, unknown])[] = [
      ['a string', 'input'],
      ['a number', 42],
      ['an array', [inputWith({})]],
      ['a non-plain object', new (class Input { reservations = []; })()],
      ['__proto__', forbidden('__proto__')],
      ['constructor', forbidden('constructor')],
      ['prototype', forbidden('prototype')],
    ];
    for (const [name, input] of bad) {
      const result = classifyOrphanReservations(input as never);
      expect(result.orphans, name).toEqual([]);
      expect(result.reportOnly, name).toEqual([]);
      expect(result.unknown.map((entry) => entry.reason), name).toEqual(['malformed-reservation']);
    }
  });

  it('classifies a reservation with a wrong-typed attemptId or reservedAtIso as unknown malformed-reservation, never an orphan', () => {
    const result = classifyOrphanReservations(
      inputWith({
        reservations: [
          { ...reservation({ id: 'res-a' }), attemptId: 7 },
          { ...reservation({ id: 'res-b' }), reservedAtIso: 1_700_000_000_000 },
          { ...reservation({ id: 'res-c' }), id: 99 },
          reservation({ id: 'res-d', reservedAtIso: '2026-11-16T10:00:00.000Z' }),
        ],
        releaseUnstartedNoAttempt: true,
      }),
    );
    expect(result.unknown.map((entry) => [entry.reservationId, entry.reason])).toEqual([
      ['malformed-2', 'malformed-reservation'],
      ['res-a', 'malformed-reservation'],
      ['res-b', 'malformed-reservation'],
    ]);
    // Only the well-formed one is released.
    expect(ids(result.orphans)).toEqual(['res-d']);
  });

  it('reads the reservations length once: a length that changes on a later read cannot extend the scan', () => {
    let lengthReads = 0;
    const list = [reservation({ id: 'res-a', reservedAtIso: '2026-11-16T10:00:00.000Z' })];
    const twoFaced = new Proxy(list, {
      get(target, prop, receiver) {
        if (prop === 'length') {
          lengthReads += 1;
          return lengthReads === 1 ? 1 : 1_000_000;
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const result = classifyOrphanReservations(inputWith({ reservations: twoFaced }));
    expect(lengthReads).toBe(1);
    expect(ids(result.reportOnly)).toEqual(['res-a']);
  });
});
