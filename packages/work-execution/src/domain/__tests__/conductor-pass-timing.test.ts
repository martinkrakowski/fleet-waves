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

  it('carries a valid remoteCallMs reading and omits a malformed one without failing the timing', () => {
    const timing = conductorPassTimingOf(2000, {
      'gate-poll': { ms: 1000, remoteCalls: 2, remoteCallMs: { sumMs: 900.4, p50Ms: 400.6, maxMs: 500.2 } },
      collect: { ms: 100, remoteCalls: 1, remoteCallMs: { sumMs: -1, p50Ms: 1, maxMs: 'x' } as never },
    });
    expect(timing?.phases.find((p) => p.phase === 'gate-poll')?.remoteCallMs).toEqual({ sumMs: 900, p50Ms: 401, maxMs: 500 });
    expect('remoteCallMs' in (timing?.phases.find((p) => p.phase === 'collect') ?? {})).toBe(false);
    expect(timing).not.toBeNull();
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

  it('reads an old record without remoteCallMs with remoteCallMs absent', () => {
    const read = readConductorPassTiming(JSON.parse(JSON.stringify(good)));
    expect(read).toEqual(good);
    for (const phase of read?.phases ?? []) {
      expect('remoteCallMs' in phase).toBe(false);
    }
  });

  it('round-trips a timing whose phases carry remoteCallMs', () => {
    const withRemote = conductorPassTimingOf(2000, {
      'remote-probe': { ms: 500, remoteCalls: 7, remoteCallMs: { sumMs: 1234, p50Ms: 100, maxMs: 900 } },
    });
    expect(withRemote?.phases.find((p) => p.phase === 'remote-probe')?.remoteCallMs).toEqual({
      sumMs: 1234,
      p50Ms: 100,
      maxMs: 900,
    });
    const roundTripped = readConductorPassTiming(JSON.parse(JSON.stringify(withRemote)), () => false);
    expect(roundTripped).toEqual(withRemote);
    // Phases without the summary keep it absent after the round-trip.
    expect('remoteCallMs' in (roundTripped?.phases.find((p) => p.phase === 'decide') ?? {})).toBe(false);
  });

  it.each([
    ['null remoteCallMs', null],
    ['an array remoteCallMs', [1, 2, 3]],
    ['a string remoteCallMs', 'fast'],
    ['a missing field (no p50Ms)', { sumMs: 1, maxMs: 2 }],
    ['a negative sumMs', { sumMs: -1, p50Ms: 1, maxMs: 2 }],
    ['an over-cap sumMs', { sumMs: 1_000_000_001, p50Ms: 1, maxMs: 2 }],
    ['a fractional p50Ms', { sumMs: 1, p50Ms: 1.5, maxMs: 2 }],
    ['a numeric string maxMs', { sumMs: 1, p50Ms: 1, maxMs: '2' }],
  ])('drops only remoteCallMs when it is %s, keeping the phase and record', (_name, badRemoteCallMs) => {
    const stored = JSON.parse(JSON.stringify(good)) as { phases: Array<Record<string, unknown>> };
    const probe = stored.phases.find((p) => p.phase === 'remote-probe')!;
    probe.remoteCallMs = badRemoteCallMs;
    const read = readConductorPassTiming(stored);
    expect(read).not.toBeNull();
    expect(read?.phases.find((p) => p.phase === 'remote-probe')).toEqual({ phase: 'remote-probe', ms: 500, remoteCalls: 7 });
  });

  it('drops only unreadable remoteCallMs and refuses wrong phase primitives', () => {
    const stored = JSON.parse(JSON.stringify(good)) as { phases: Array<Record<string, unknown>> };
    (stored.phases.find((p) => p.phase === 'remote-probe') as Record<string, unknown>).ms = '500';
    expect(readConductorPassTiming(stored)).toBeNull();
    const stored2 = JSON.parse(JSON.stringify(good)) as { phases: Array<Record<string, unknown>> };
    (stored2.phases.find((p) => p.phase === 'remote-probe') as Record<string, unknown>).remoteCalls = '7';
    expect(readConductorPassTiming(stored2)).toBeNull();
  });

  it('still refuses a wrong phase order and a wrong length even with remoteCallMs present', () => {
    const withRemote = conductorPassTimingOf(2000, {
      'remote-probe': { ms: 500, remoteCalls: 7, remoteCallMs: { sumMs: 1, p50Ms: 1, maxMs: 1 } },
    })!;
    expect(readConductorPassTiming({ durationMs: 2000, phases: [...withRemote.phases].reverse() })).toBeNull();
    expect(readConductorPassTiming({ durationMs: 2000, phases: withRemote.phases.slice(1) })).toBeNull();
  });

  const sparsePhases: unknown[] = new Array(7);
  it.each([
    ['null input', null],
    ['undefined input', undefined],
    ['a non-iterable phases field', { durationMs: 1, phases: 'nope' }],
    ['a sparse phases array', { durationMs: 1, phases: sparsePhases }],
    ['a wrong primitive (number phase)', { durationMs: 1, phases: [{ phase: 1, ms: 0, remoteCalls: 0 }] }],
    ['an array-like phases with a lying enormous length', { durationMs: 1, phases: Object.assign(Object.create(Array.prototype), { length: 2 ** 31 }) }],
    ['prototype-polluting keys', Object.assign(JSON.parse('{"durationMs":1,"phases":[{"phase":"decide","ms":0,"remoteCalls":0}]}'), {})],
  ])('refuses %s with null', (_name, value) => {
    expect(readConductorPassTiming(value)).toBeNull();
  });

  it('refuses a throwing getter with null without invoking it', () => {
    let calls = 0;
    const hostile = {
      get durationMs(): number {
        calls += 1;
        throw new Error('nope');
      },
      phases: [],
    };
    expect(readConductorPassTiming(hostile)).toBeNull();
    expect(calls).toBe(0);
  });

  it('carries remoteCallMs on the decide phase', () => {
    const timing = conductorPassTimingOf(100, { decide: { ms: 0, remoteCalls: 1, remoteCallMs: { sumMs: 2, p50Ms: 2, maxMs: 2 } } });
    const decide = timing?.phases.find((p) => p.phase === 'decide');
    expect(decide?.remoteCalls).toBe(1);
    expect(decide?.remoteCallMs).toEqual({ sumMs: 2, p50Ms: 2, maxMs: 2 });
  });

  it('refuses a getter readings object with null without invoking it', () => {
    let calls = 0;
    const readings = {
      get collect(): { ms: number; remoteCalls: number } {
        calls += 1;
        return { ms: 1, remoteCalls: 1 };
      },
    };
    expect(conductorPassTimingOf(10, readings)).toBeNull();
    expect(calls).toBe(0);
  });

  it('refuses a Proxy record with null, without invoking any getter', () => {
    let getterRan = false;
    const hostile = new Proxy(
      { durationMs: 1, phases: [] },
      {
        get(target, key) {
          if (key === 'durationMs') {
            getterRan = true;
          }
          return Reflect.get(target, key);
        },
      },
    );
    expect(readConductorPassTiming(hostile, (v) => typeof v === 'object' && v !== null && v === hostile)).toBeNull();
    expect(getterRan).toBe(false);
  });

  it('ignores prototype-polluting keys without mutating Object.prototype', () => {
    const hostile: Record<string, unknown> = { durationMs: 1, phases: [] };
    Object.defineProperty(hostile, '__proto__', { value: { durationMs: 99 }, enumerable: true, writable: true, configurable: true });
    expect(readConductorPassTiming(hostile)).toBeNull();
    expect((Object.prototype as unknown as Record<string, unknown>).durationMs).toBeUndefined();
    expect((Object.prototype as unknown as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('refuses a sparse phases array via the snapshot, and holes are not read', () => {
    const sparse: unknown[] = new Array(CONDUCTOR_PASS_PHASES.length);
    sparse[0] = { phase: 'decide', ms: 0, remoteCalls: 0 };
    expect(readConductorPassTiming({ durationMs: 1, phases: sparse })).toBeNull();
  });

  it('refuses a non-finite number anywhere in the record (the snapshot refuses before the read)', () => {
    const stored = JSON.parse(JSON.stringify(good)) as { phases: Array<Record<string, unknown>> };
    (stored.phases.find((p) => p.phase === 'remote-probe') as Record<string, unknown>).remoteCallMs = {
      sumMs: 1,
      p50Ms: Number.POSITIVE_INFINITY,
      maxMs: 2,
    };
    expect(readConductorPassTiming(stored)).toBeNull();
  });

  it('drops an over-cap remoteCallMs when building via conductorPassTimingOf', () => {
    const timing = conductorPassTimingOf(2000, {
      'remote-probe': { ms: 1, remoteCalls: 1, remoteCallMs: { sumMs: 1, p50Ms: 1.5e9, maxMs: 2 } },
    });
    expect(timing).not.toBeNull();
    expect('remoteCallMs' in (timing?.phases.find((p) => p.phase === 'remote-probe') ?? {})).toBe(false);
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

describe('conductorPassTimingOf non-finite readings', () => {
  it('refuses a non-finite remoteCallMs field with null (the snapshot refuses it before the build)', () => {
    expect(conductorPassTimingOf(10, { collect: { ms: 1, remoteCalls: 1, remoteCallMs: { sumMs: 1, p50Ms: Number.NaN, maxMs: 2 } } })).toBeNull();
  });
});
