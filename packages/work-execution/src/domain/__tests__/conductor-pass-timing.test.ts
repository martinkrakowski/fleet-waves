import { describe, expect, it } from 'vitest';

import {
  CONDUCTOR_PASS_PHASES,
  conductorPassTimingOf,
  medianOf,
  readConductorPassTiming,
  slowestPhaseOf,
} from '../conductor-pass-timing.js';
import { conductorPassTraceOf, readConductorPassTrace } from '../conductor-pass-trace.js';

const LIMITS = { maxActiveRuns: 2, passConcurrency: 1, dispatchStaggerMs: 20000 };
const BASE = {
  passId: 'pass-1',
  nowIso: '2026-12-02T10:00:00.000Z',
  holderId: 'driver-x',
  halted: false,
  progressed: true,
  runs: [],
  attention: [],
};

describe('conductorPassTimingOf', () => {
  it('lists every phase in order and gives decide the unaccounted time', () => {
    const timing = conductorPassTimingOf(10_000, {
      'gate-poll': { ms: 4000, remoteCalls: 3 },
      'pr-ops': { ms: 1000, remoteCalls: 0 },
    });
    expect(timing?.phases.map((p) => p.phase)).toEqual([...CONDUCTOR_PASS_PHASES]);
    expect(timing?.durationMs).toBe(10_000);
    expect(timing?.phases.find((p) => p.phase === 'decide')?.ms).toBe(5000);
    expect(timing?.phases.find((p) => p.phase === 'gate-poll')?.remoteCalls).toBe(3);
  });

  it('never gives decide a negative share when phases overlap the wall time', () => {
    const timing = conductorPassTimingOf(1000, { collect: { ms: 3000, remoteCalls: 1 } });
    expect(timing?.phases[0]).toEqual({ phase: 'decide', ms: 0, remoteCalls: 0 });
  });

  it('refuses a non-finite or negative duration', () => {
    expect(conductorPassTimingOf(Number.NaN, {})).toBeNull();
    expect(conductorPassTimingOf(-5, {})).toBeNull();
    expect(conductorPassTimingOf(-0.4, {})).toBeNull();
  });
});

describe('readConductorPassTiming', () => {
  const good = conductorPassTimingOf(2000, { 'remote-probe': { ms: 500, remoteCalls: 7 } });

  it('round-trips a built timing', () => {
    expect(readConductorPassTiming(JSON.parse(JSON.stringify(good)))).toEqual(good);
  });

  it.each([
    ['null', null],
    ['an array', []],
    ['a wrong phase order', { durationMs: 1, phases: [...(good?.phases ?? [])].reverse() }],
    ['a short phase list', { durationMs: 1, phases: (good?.phases ?? []).slice(1) }],
    ['a negative duration', { ...good, durationMs: -1 }],
    ['a fractional call count', { ...good, phases: (good?.phases ?? []).map((p) => ({ ...p, remoteCalls: 0.5 })) }],
    ['a string duration', { ...good, durationMs: '5' }],
  ])('reads %s as null', (_name, value) => {
    expect(readConductorPassTiming(value)).toBeNull();
  });

  it('reads a Proxy-free plain record only, never a class instance', () => {
    class Fake {
      durationMs = 1;
      phases = good?.phases;
    }
    expect(readConductorPassTiming(new Fake())).toBeNull();
  });
});

describe('slowestPhaseOf and medianOf', () => {
  it('names the phase with the most time and null when none spent any', () => {
    const timing = conductorPassTimingOf(10_000, {
      'gate-poll': { ms: 6000, remoteCalls: 9 },
      collect: { ms: 2000, remoteCalls: 1 },
    });
    expect(slowestPhaseOf(timing!)).toMatchObject({ phase: 'gate-poll', remoteCalls: 9 });
    expect(slowestPhaseOf(conductorPassTimingOf(0, {})!)).toBeNull();
  });

  it('takes the mean of the two middle values for an even count and null for none', () => {
    expect(medianOf([5, 1, 3])).toBe(3);
    expect(medianOf([4, 1, 3, 2])).toBe(2.5);
    expect(medianOf([])).toBeNull();
  });
});

describe('the pass trace carries the timing', () => {
  it('stores and reads a valid timing', () => {
    const timing = conductorPassTimingOf(3000, { 'diff-check': { ms: 1000, remoteCalls: 2 } })!;
    const built = conductorPassTraceOf({ ...BASE, timing }, LIMITS);
    expect(built.ok && built.record.timing).toEqual(timing);
  });

  it('reads a pre-PF3 record with no timing', () => {
    const built = conductorPassTraceOf(BASE, LIMITS);
    expect(built.ok && built.record.timing).toBeUndefined();
  });

  it('drops an unreadable timing when building, but refuses a stored record that carries one', () => {
    const bad = { durationMs: -1, phases: [] } as never;
    const built = conductorPassTraceOf({ ...BASE, timing: bad }, LIMITS);
    expect(built.ok && 'timing' in built.record).toBe(false);
    const stored = { ...BASE, ...LIMITS, schemaVersion: 1, timing: bad };
    expect(readConductorPassTrace(stored)).toEqual({ ok: false, reason: 'malformed' });
  });
});
