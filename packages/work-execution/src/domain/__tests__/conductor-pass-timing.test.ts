import { describe, expect, it } from 'vitest';

import {
  CONDUCTOR_PASS_PHASES,
  CONDUCTOR_STATE_READ_FILES,
  conductorPassTimingOf,
  medianOf,
  readConductorPassTiming,
  slowestPhaseOf,
} from '../conductor-pass-timing.js';
import { CONDUCTOR_PASS_TRACE_SCHEMA_VERSION, conductorPassTraceOf, readConductorPassTrace } from '../conductor-pass-trace.js';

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
    expect(timing?.phases[0]).toEqual({ phase: 'decide', ms: 0, remoteCalls: 0, verbCalls: 0, verbFallbacks: 0, shadowMismatches: 0 });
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
    expect(read?.phases.find((p) => p.phase === 'remote-probe')).toEqual({
      phase: 'remote-probe',
      ms: 500,
      remoteCalls: 7,
      verbCalls: 0,
      verbFallbacks: 0,
      shadowMismatches: 0,
    });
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

describe('stateReads in the pass timing', () => {
  const READS = [
    { file: 'attempts', count: 3, totalMs: 12 },
    { file: 'lane-runs', count: 1, totalMs: 40 },
  ] as const;
  const base = conductorPassTimingOf(2000, { 'remote-probe': { ms: 500, remoteCalls: 7 } })!;
  const stored = (stateReads: unknown): Record<string, unknown> => ({ ...JSON.parse(JSON.stringify(base)), stateReads });
  const isHostileProxy = (target: unknown) => (value: unknown): boolean => value === target;

  it('lists the file tokens in their fixed order', () => {
    expect([...CONDUCTOR_STATE_READ_FILES]).toEqual(['attempts', 'run-journal', 'lane-runs', 'assessments']);
  });

  it('carries stateReads, rounded to non-negative integers, and keeps the phases', () => {
    const timing = conductorPassTimingOf(2000, { 'remote-probe': { ms: 500, remoteCalls: 7 } }, [
      { file: 'attempts', count: 2.4, totalMs: 11.6 },
      { file: 'run-journal', count: 1, totalMs: -0.4 },
    ]);
    expect(timing?.stateReads).toEqual([
      { file: 'attempts', count: 2, totalMs: 12 },
      { file: 'run-journal', count: 1, totalMs: 0 },
    ]);
    expect(timing?.phases).toEqual(base.phases);
    expect(timing?.durationMs).toBe(2000);
  });

  it('omits stateReads when undefined or empty', () => {
    expect('stateReads' in conductorPassTimingOf(10, {}, undefined)!).toBe(false);
    expect('stateReads' in conductorPassTimingOf(10, {}, [])!).toBe(false);
    expect('stateReads' in conductorPassTimingOf(10, {})!).toBe(false);
  });

  it.each([
    ['a non-array', 123],
    ['null', null],
    ['an unknown file token', [{ file: 'sessions', count: 1, totalMs: 1 }]],
    ['a duplicate file token', [READS[0], { ...READS[0], count: 9 }]],
    ['more entries than file tokens', [...READS, { file: 'run-journal', count: 1, totalMs: 1 }, { file: 'attempts', count: 1, totalMs: 1 }]],
    ['an over-limit count', [{ file: 'attempts', count: 1_000_000_001, totalMs: 1 }]],
    ['an over-limit totalMs', [{ file: 'attempts', count: 1, totalMs: 1_000_000_001 }]],
    ['a string count', [{ file: 'attempts', count: '1', totalMs: 1 }]],
    ['a numeric file', [{ file: 1, count: 1, totalMs: 1 }]],
    ['an extra key', [{ file: 'attempts', count: 1, totalMs: 1, extra: 1 }]],
    ['a non-finite totalMs', [{ file: 'attempts', count: 1, totalMs: Number.NaN }]],
    ['a sparse array', new Array(1)],
  ])('refuses %s with null when building', (_name, stateReads) => {
    expect(conductorPassTimingOf(10, {}, stateReads as never)).toBeNull();
  });

  it('refuses a throwing getter on stateReads with null without invoking it', () => {
    let calls = 0;
    const entry = {
      file: 'attempts',
      get count(): number {
        calls += 1;
        throw new Error('nope');
      },
      totalMs: 1,
    };
    expect(conductorPassTimingOf(10, {}, [entry] as never)).toBeNull();
    expect(calls).toBe(0);
  });

  it('refuses a Proxy stateReads with null when building', () => {
    const list = [READS[0]];
    const proxy = new Proxy(list, {});
    expect(conductorPassTimingOf(10, {}, proxy as never, isHostileProxy(proxy))).toBeNull();
  });

  it('round-trips stateReads through the reader', () => {
    const timing = conductorPassTimingOf(2000, { 'remote-probe': { ms: 500, remoteCalls: 7 } }, READS)!;
    expect(timing.stateReads).toEqual(READS);
    expect(readConductorPassTiming(JSON.parse(JSON.stringify(timing)))).toEqual(timing);
  });

  it('reads a pre-PM1a2 timing without stateReads', () => {
    const read = readConductorPassTiming(JSON.parse(JSON.stringify(base)));
    expect(read).toEqual(base);
    expect('stateReads' in read!).toBe(false);
  });

  it.each([
    ['null', null],
    ['an empty list', []],
  ])('reads a timing whose stateReads is %s with stateReads omitted', (_name, stateReads) => {
    const read = readConductorPassTiming(stored(stateReads));
    expect(read).toEqual(base);
    expect('stateReads' in read!).toBe(false);
  });

  it.each([
    ['a number', 123],
    ['a plain object', {}],
    ['an array-like object with a lying enormous length', { length: 1e9 }],
    ['an unknown file token', [{ file: 'sessions', count: 1, totalMs: 1 }]],
    ['a negative count', [{ file: 'attempts', count: -1, totalMs: 1 }]],
    ['a fractional totalMs', [{ file: 'attempts', count: 1, totalMs: 1.5 }]],
    ['an over-limit count', [{ file: 'attempts', count: 1_000_000_001, totalMs: 1 }]],
    ['a duplicate file token', [READS[0], READS[0]]],
    ['more entries than file tokens', [READS[0], READS[1], { file: 'run-journal', count: 1, totalMs: 1 }, READS[0]]],
    ['a numeric file', [{ file: 7, count: 1, totalMs: 1 }]],
    ['a string count', [{ file: 'attempts', count: '1', totalMs: 1 }]],
    ['a string totalMs', [{ file: 'attempts', count: 1, totalMs: '1' }]],
    ['an entry with an extra key', [{ file: 'attempts', count: 1, totalMs: 1, extra: true }]],
    ['an entry missing totalMs', [{ file: 'attempts', count: 1 }]],
    ['a non-record entry', ['attempts']],
    ['an own __proto__ key', [JSON.parse('{"file":"attempts","count":1,"totalMs":1,"__proto__":{"polluted":true}}')]],
    ['an own constructor key', [JSON.parse('{"file":"attempts","count":1,"totalMs":1,"constructor":{"prototype":{"polluted":true}}}')]],
  ])('drops only unreadable stateReads and keeps valid phase timing: %s', (_name, stateReads) => {
    const read = readConductorPassTiming(stored(stateReads));
    expect(read).toEqual(base);
    expect('stateReads' in read!).toBe(false);
    expect((Object.prototype as unknown as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('refuses a sparse stateReads array with null, since the snapshot refuses the whole record', () => {
    expect(readConductorPassTiming(stored(new Array(2)))).toBeNull();
  });

  it('refuses a throwing getter on stateReads or its entry with null without invoking it', () => {
    let calls = 0;
    const throwing: Record<string, unknown> = { ...base };
    Object.defineProperty(throwing, 'stateReads', {
      enumerable: true,
      get(): unknown {
        calls += 1;
        throw new Error('nope');
      },
    });
    expect(readConductorPassTiming(throwing)).toBeNull();
    const entry = {
      file: 'attempts',
      get count(): number {
        calls += 1;
        throw new Error('nope');
      },
      totalMs: 1,
    };
    expect(readConductorPassTiming({ ...base, stateReads: [entry] })).toBeNull();
    expect(calls).toBe(0);
  });

  it('refuses a Proxy stateReads with null without firing its traps', () => {
    let trapped = false;
    const proxy = new Proxy([READS[0]], {
      get(target, key, receiver) {
        trapped = true;
        return Reflect.get(target, key, receiver);
      },
      getOwnPropertyDescriptor(target, key) {
        trapped = true;
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    expect(readConductorPassTiming({ ...base, stateReads: proxy }, isHostileProxy(proxy))).toBeNull();
    expect(trapped).toBe(false);
  });

  it('keeps stateReads at the stored cap without allocating more', () => {
    const read = readConductorPassTiming(
      stored([
        { file: 'attempts', count: 1_000_000_000, totalMs: 1_000_000_000 },
        { file: 'run-journal', count: 0, totalMs: 0 },
        { file: 'lane-runs', count: 1, totalMs: 1 },
      ]),
    );
    expect(read?.stateReads).toHaveLength(3);
    expect(read?.stateReads?.[0]).toEqual({ file: 'attempts', count: 1_000_000_000, totalMs: 1_000_000_000 });
  });

  it('keeps the trace schema version and stores the timing with its stateReads in the pass trace', () => {
    const timing = conductorPassTimingOf(3000, { 'diff-check': { ms: 1000, remoteCalls: 2 } }, READS)!;
    const built = conductorPassTraceOf({ ...BASE, timing }, LIMITS);
    expect(built.ok && built.record.timing).toEqual(timing);
    expect(built.ok && built.record.schemaVersion).toBe(CONDUCTOR_PASS_TRACE_SCHEMA_VERSION);
    expect(CONDUCTOR_PASS_TRACE_SCHEMA_VERSION).toBe(1);
  });
});

describe('conductorPassTimingOf non-finite readings', () => {
  it('refuses a non-finite remoteCallMs field with null (the snapshot refuses it before the build)', () => {
    expect(conductorPassTimingOf(10, { collect: { ms: 1, remoteCalls: 1, remoteCallMs: { sumMs: 1, p50Ms: Number.NaN, maxMs: 2 } } })).toBeNull();
  });
});

describe('gatePollSources in the pass timing', () => {
  const SOURCES = [
    { source: 'brief-manifest-reread', remoteCalls: 2, ms: 120 },
    { source: 'batched-status', remoteCalls: 1, ms: 30 },
    { source: 'diff-predicate', remoteCalls: 0, ms: 200 },
    { source: 'receipt-reads', remoteCalls: 4, ms: 45 },
  ] as const;
  const base = conductorPassTimingOf(2000, { 'remote-probe': { ms: 500, remoteCalls: 7 } })!;
  const stored = (gatePollSources: unknown): Record<string, unknown> => ({ ...JSON.parse(JSON.stringify(base)), gatePollSources });
  const isHostileProxy = (target: unknown) => (value: unknown): boolean => value === target;

  it('carries gatePollSources in CONDUCTOR_GATE_POLL_SOURCES order regardless of the input order', () => {
    const timing = conductorPassTimingOf(2000, { 'remote-probe': { ms: 500, remoteCalls: 7 } }, undefined, undefined, [
      SOURCES[3],
      SOURCES[1],
      SOURCES[0],
      SOURCES[2],
    ]);
    expect(timing?.gatePollSources).toEqual([...SOURCES]);
    expect(timing?.phases).toEqual(base.phases);
    expect(timing?.durationMs).toBe(2000);
  });

  it('omits gatePollSources when absent or empty', () => {
    expect('gatePollSources' in conductorPassTimingOf(10, {}, undefined, undefined, undefined)!).toBe(false);
    expect('gatePollSources' in conductorPassTimingOf(10, {}, undefined, undefined, [])!).toBe(false);
    expect('gatePollSources' in conductorPassTimingOf(10, {})!).toBe(false);
  });

  it.each([
    ['null', null],
    ['a non-iterable object', { length: 1 }],
    ['an array-like object with a lying enormous length', { length: 1_000_000_000 }],
    ['a sparse array', new Array(1)],
    ['more entries than source tokens', [...SOURCES, { source: 'batched-status', remoteCalls: 1, ms: 1 }]],
  ])('refuses null, non-array, sparse, and over-length gatePollSources with null: %s', (_name, gatePollSources) => {
    expect(conductorPassTimingOf(10, {}, undefined, undefined, gatePollSources as never)).toBeNull();
  });

  it('refuses a Proxy gatePollSources with null without firing its traps', () => {
    let trapped = false;
    const proxy = new Proxy([SOURCES[0]], {
      get(target, key, receiver) {
        trapped = true;
        return Reflect.get(target, key, receiver);
      },
      getOwnPropertyDescriptor(target, key) {
        trapped = true;
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    expect(conductorPassTimingOf(10, {}, undefined, isHostileProxy(proxy), proxy as never)).toBeNull();
    expect(trapped).toBe(false);
  });

  it('refuses a throwing getter inside gatePollSources with null without invoking it', () => {
    let calls = 0;
    const entry = {
      source: 'batched-status',
      get remoteCalls(): number {
        calls += 1;
        throw new Error('nope');
      },
      ms: 1,
    };
    expect(conductorPassTimingOf(10, {}, undefined, undefined, [entry] as never)).toBeNull();
    expect(calls).toBe(0);
  });

  it.each([
    ['an unknown source token', [{ source: 'sessions', remoteCalls: 1, ms: 1 }]],
    ['a duplicate source token', [SOURCES[0], SOURCES[0]]],
    ['a numeric source (a number where a string is declared)', [{ source: 1, remoteCalls: 1, ms: 1 }]],
    ['a string remoteCalls (a string where a number is declared)', [{ source: 'batched-status', remoteCalls: '1', ms: 1 }]],
    ['a string ms (the reverse wrong primitive)', [{ source: 'batched-status', remoteCalls: 1, ms: '1' }]],
    ['a negative remoteCalls', [{ source: 'batched-status', remoteCalls: -1, ms: 1 }]],
    ['a negative ms', [{ source: 'batched-status', remoteCalls: 1, ms: -0.5 }]],
    ['a fractional remoteCalls', [{ source: 'batched-status', remoteCalls: 1.5, ms: 1 }]],
    ['a fractional ms', [{ source: 'batched-status', remoteCalls: 1, ms: 1.5 }]],
    ['a non-finite remoteCalls', [{ source: 'batched-status', remoteCalls: Number.POSITIVE_INFINITY, ms: 1 }]],
    ['a NaN ms', [{ source: 'batched-status', remoteCalls: 1, ms: Number.NaN }]],
    ['an over-cap remoteCalls', [{ source: 'batched-status', remoteCalls: 1_000_000_001, ms: 1 }]],
    ['an over-cap ms', [{ source: 'batched-status', remoteCalls: 1, ms: 1_000_000_001 }]],
    ['an extra key', [{ source: 'batched-status', remoteCalls: 1, ms: 1, extra: true }]],
    ['a missing ms', [{ source: 'batched-status', remoteCalls: 1 }]],
    ['a non-record entry', ['batched-status']],
    ['an own __proto__ key', [JSON.parse('{"source":"batched-status","remoteCalls":1,"ms":1,"__proto__":{"polluted":true}}')]],
    ['an own constructor key', [JSON.parse('{"source":"batched-status","remoteCalls":1,"ms":1,"constructor":{"prototype":{"polluted":true}}}')]],
  ])('refuses malformed gatePollSources entries with null: %s', (_name, gatePollSources) => {
    expect(conductorPassTimingOf(10, {}, undefined, undefined, gatePollSources as never)).toBeNull();
    expect((Object.prototype as unknown as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('round-trips gatePollSources through the reader and the pass trace', () => {
    const timing = conductorPassTimingOf(2000, { 'remote-probe': { ms: 500, remoteCalls: 7 } }, undefined, undefined, [
      SOURCES[0],
      SOURCES[2],
    ])!;
    expect(timing.gatePollSources).toEqual([SOURCES[0], SOURCES[2]]);
    expect(readConductorPassTiming(JSON.parse(JSON.stringify(timing)))).toEqual(timing);
    const built = conductorPassTraceOf({ ...BASE, timing }, LIMITS);
    expect(built.ok && built.record.timing).toEqual(timing);
  });

  it('keeps gatePollSources at the stored cap without allocating more', () => {
    const read = readConductorPassTiming(
      stored([
        { source: 'brief-manifest-reread', remoteCalls: 1_000_000_000, ms: 1_000_000_000 },
        { source: 'batched-status', remoteCalls: 0, ms: 0 },
        { source: 'diff-predicate', remoteCalls: 1, ms: 1 },
        { source: 'receipt-reads', remoteCalls: 2, ms: 2 },
      ]),
    );
    expect(read?.gatePollSources).toHaveLength(4);
    expect(read?.gatePollSources?.[0]).toEqual({ source: 'brief-manifest-reread', remoteCalls: 1_000_000_000, ms: 1_000_000_000 });
  });

  it('reads an older record without gatePollSources', () => {
    const withSources = conductorPassTimingOf(2000, { 'remote-probe': { ms: 500, remoteCalls: 7 } }, undefined, undefined, [SOURCES[0]])!;
    const older = JSON.parse(JSON.stringify(withSources)) as Record<string, unknown>;
    delete older.gatePollSources;
    const read = readConductorPassTiming(older);
    expect(read).toEqual(base);
    expect('gatePollSources' in read!).toBe(false);
    expect(readConductorPassTiming(JSON.parse(JSON.stringify(base)))).toEqual(base);
  });

  it('drops hostile or malformed gatePollSources without invoking getters or traps', () => {
    const malformed: Array<[string, unknown]> = [
      ['null', null],
      ['a number', 123],
      ['a plain object', {}],
      ['an array-like object with a lying enormous length', { length: 1e9 }],
      ['a sparse array', new Array(2)],
      ['an unknown source token', [{ source: 'sessions', remoteCalls: 1, ms: 1 }]],
      ['a duplicate source token', [SOURCES[0], SOURCES[0]]],
      ['a numeric source', [{ source: 7, remoteCalls: 1, ms: 1 }]],
      ['a string remoteCalls', [{ source: 'batched-status', remoteCalls: '1', ms: 1 }]],
      ['a negative ms', [{ source: 'batched-status', remoteCalls: 1, ms: -1 }]],
      ['a fractional ms', [{ source: 'batched-status', remoteCalls: 1, ms: 1.5 }]],
      ['an over-cap ms', [{ source: 'batched-status', remoteCalls: 1, ms: 1_000_000_001 }]],
      ['an entry with an extra key', [{ source: 'batched-status', remoteCalls: 1, ms: 1, extra: true }]],
      ['an entry missing remoteCalls', [{ source: 'batched-status', ms: 1 }]],
      ['a non-record entry', ['batched-status']],
      ['an own __proto__ key', [JSON.parse('{"source":"batched-status","remoteCalls":1,"ms":1,"__proto__":{"polluted":true}}')]],
      ['an own prototype key', [JSON.parse('{"source":"batched-status","remoteCalls":1,"ms":1,"prototype":{"polluted":true}}')]],
    ];
    for (const [name, value] of malformed) {
      const read = readConductorPassTiming(stored(value));
      expect(read, name).toEqual(base);
      expect('gatePollSources' in read!, name).toBe(false);
    }
    expect((Object.prototype as unknown as Record<string, unknown>).polluted).toBeUndefined();

    // A throwing getter on an entry's field: dropped, getter never invoked.
    let getterCalls = 0;
    const entry = {
      source: 'batched-status',
      get remoteCalls(): number {
        getterCalls += 1;
        throw new Error('nope');
      },
      ms: 1,
    };
    expect(readConductorPassTiming({ ...base, gatePollSources: [entry] })).toEqual(base);
    expect(getterCalls).toBe(0);

    // A throwing getter on the record's own gatePollSources property.
    const hostileRecord: Record<string, unknown> = JSON.parse(JSON.stringify(base));
    Object.defineProperty(hostileRecord, 'gatePollSources', {
      enumerable: true,
      get(): unknown {
        getterCalls += 1;
        throw new Error('nope');
      },
    });
    expect(readConductorPassTiming(hostileRecord)).toEqual(base);
    expect(getterCalls).toBe(0);

    // A Proxy in the gatePollSources field: dropped, no trap fired.
    let trapped = false;
    const proxy = new Proxy([SOURCES[0]], {
      get(target, key, receiver) {
        trapped = true;
        return Reflect.get(target, key, receiver);
      },
      getOwnPropertyDescriptor(target, key) {
        trapped = true;
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    expect(readConductorPassTiming({ ...base, gatePollSources: proxy }, isHostileProxy(proxy))).toEqual(base);
    expect(trapped).toBe(false);

    // A Proxy or a throwing getter at the root still refuses the whole timing.
    const rootProxy = new Proxy({ ...base }, {});
    expect(readConductorPassTiming(rootProxy, (value) => value === rootProxy)).toBeNull();
    const rootHostile: Record<string, unknown> = {};
    Object.defineProperty(rootHostile, 'durationMs', {
      enumerable: true,
      get(): number {
        getterCalls += 1;
        throw new Error('nope');
      },
    });
    rootHostile.phases = base.phases;
    expect(readConductorPassTiming(rootHostile)).toBeNull();
    expect(getterCalls).toBe(0);
  });

  it('never runs a sibling getter when the snapshot refuses inside gatePollSources', () => {
    // `gatePollSources` is hostile, and a sibling key ordered after it carries
    // a side-effecting (benign) getter: the snapshot stops at the refusal
    // before descriptor-checking that sibling, so the stripped-record retry
    // must refuse it by descriptor instead of reading its value through a
    // second getter invocation.
    let siblingGetterCalls = 0;
    const hostile: Record<string, unknown> = JSON.parse(JSON.stringify(base));
    Object.defineProperty(hostile, 'gatePollSources', {
      enumerable: true,
      get(): unknown {
        throw new Error('nope');
      },
    });
    Object.defineProperty(hostile, 'zSibling', {
      enumerable: true,
      get(): number {
        siblingGetterCalls += 1;
        return 1;
      },
    });
    expect(readConductorPassTiming(hostile)).toBeNull();
    expect(siblingGetterCalls).toBe(0);
  });
});

describe('verb transport counts', () => {
  const stored = (patch: Record<string, unknown>): unknown => {
    const timing = conductorPassTimingOf(2000, { collect: { ms: 100, remoteCalls: 1 } });
    const copy = JSON.parse(JSON.stringify(timing)) as { phases: Array<Record<string, unknown>> };
    Object.assign(copy.phases.find((p) => p.phase === 'collect') ?? {}, patch);
    return copy;
  };

  it('a stored timing without the new fields reads with all three as 0', () => {
    const copy = JSON.parse(JSON.stringify(conductorPassTimingOf(2000, {}))) as { phases: Array<Record<string, unknown>> };
    for (const phase of copy.phases) {
      delete phase.verbCalls;
      delete phase.verbFallbacks;
      delete phase.shadowMismatches;
    }
    const read = readConductorPassTiming(copy);
    expect(read?.phases).toHaveLength(CONDUCTOR_PASS_PHASES.length);
    for (const phase of read?.phases ?? []) {
      expect([phase.verbCalls, phase.verbFallbacks, phase.shadowMismatches]).toEqual([0, 0, 0]);
    }
  });

  it.each([
    ['a negative verbCalls', { verbCalls: -1 }],
    ['a fractional verbFallbacks', { verbFallbacks: 1.5 }],
    ['a string shadowMismatches', { shadowMismatches: '2' }],
    ['an over-cap verbCalls', { verbCalls: 1_000_000_001 }],
    ['a null verbFallbacks', { verbFallbacks: null }],
  ])('a negative or non-integer verb count drops the timing, as an invalid remoteCalls does (%s)', (_name, patch) => {
    expect(readConductorPassTiming(stored({ remoteCalls: 1 }))).not.toBeNull();
    expect(readConductorPassTiming(stored(patch))).toBeNull();
    expect(readConductorPassTiming(stored({ remoteCalls: -1 }))).toBeNull();
  });

  it('conductorPassTimingOf refuses negative or non-finite verb counts with null', () => {
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, 1_000_000_001, '2' as never]) {
      for (const field of ['verbCalls', 'verbFallbacks', 'shadowMismatches'] as const) {
        expect(conductorPassTimingOf(1000, { collect: { ms: 1, remoteCalls: 0, [field]: bad } })).toBeNull();
        expect(conductorPassTimingOf(1000, { decide: { ms: 0, remoteCalls: 0, [field]: bad } })).toBeNull();
      }
    }
    expect(conductorPassTimingOf(1000, { collect: { ms: 1, remoteCalls: 0, verbCalls: 2.6 } })?.phases[4]?.verbCalls).toBe(3);
  });

  it('round-trips a timing carrying verbCalls, verbFallbacks and shadowMismatches', () => {
    const timing = conductorPassTimingOf(2000, {
      decide: { ms: 0, remoteCalls: 0, verbCalls: 5, verbFallbacks: 1, shadowMismatches: 2 },
      collect: { ms: 100, remoteCalls: 1, verbCalls: 3, verbFallbacks: 0, shadowMismatches: 4 },
    });
    expect(timing?.phases.find((p) => p.phase === 'decide')).toMatchObject({ verbCalls: 5, verbFallbacks: 1, shadowMismatches: 2 });
    expect(timing?.phases.find((p) => p.phase === 'collect')).toMatchObject({ verbCalls: 3, verbFallbacks: 0, shadowMismatches: 4 });
    expect(readConductorPassTiming(JSON.parse(JSON.stringify(timing)))).toEqual(timing);
  });
});

describe('state writes, lock waits and per-phase state time', () => {
  const WRITES = [{ file: 'attempts', count: 2, totalMs: 30 }] as const;
  const WAITS = [{ file: 'attempts', count: 2, totalMs: 7 }, { file: 'assessments', count: 1, totalMs: 4 }] as const;
  const READINGS = { 'gate-poll': { ms: 100, remoteCalls: 1, stateReadMs: 11, stateWriteMs: 30, lockWaitMs: 11 } };
  const full = conductorPassTimingOf(200, READINGS, undefined, undefined, undefined, { stateWrites: WRITES, lockWaits: WAITS })!;
  const bare = conductorPassTimingOf(200, { 'gate-poll': { ms: 100, remoteCalls: 1 } })!;
  const plain = (value: unknown): Record<string, unknown> => JSON.parse(JSON.stringify(value)) as Record<string, unknown>;

  it('round-trips both lists and the per-phase fields, and reads a record without them', () => {
    expect(full.stateWrites).toEqual(WRITES);
    expect(full.lockWaits).toEqual(WAITS);
    expect(full.phases.find((p) => p.phase === 'gate-poll')).toMatchObject({ stateReadMs: 11, stateWriteMs: 30, lockWaitMs: 11 });
    expect(readConductorPassTiming(plain(full))).toEqual(full);
    expect(readConductorPassTiming(plain(bare))).toEqual(bare);
    for (const key of ['stateWrites', 'lockWaits']) {
      expect(key in bare).toBe(false);
    }
    expect('stateWriteMs' in bare.phases[1]!).toBe(false);
  });

  it('rounds live values and carries the per-phase fields on the decide phase too', () => {
    const timing = conductorPassTimingOf(50, { decide: { ms: 0, remoteCalls: 0, stateReadMs: 1.6, lockWaitMs: 2.4 } }, undefined, undefined, undefined, {
      stateWrites: [{ file: 'lane-runs', count: 1, totalMs: 3.7 }],
    })!;
    expect(timing.phases[0]).toMatchObject({ phase: 'decide', stateReadMs: 2, lockWaitMs: 2 });
    expect('stateWriteMs' in timing.phases[0]!).toBe(false);
    expect(timing.stateWrites).toEqual([{ file: 'lane-runs', count: 1, totalMs: 4 }]);
  });

  it.each([
    ['a number', 1],
    ['null', null],
    ['an array-like object with an enormous length', { length: 1e9 }],
    ['an unknown file token', [{ file: 'sessions', count: 1, totalMs: 1 }]],
    ['a duplicate file token', [WRITES[0], WRITES[0]]],
    ['a negative count', [{ file: 'attempts', count: -1, totalMs: 1 }]],
    ['a string total', [{ file: 'attempts', count: 1, totalMs: '1' }]],
    ['an extra key', [{ file: 'attempts', count: 1, totalMs: 1, extra: 1 }]],
    ['an own __proto__ key', [JSON.parse('{"file":"attempts","count":1,"totalMs":1,"__proto__":{"polluted":true}}')]],
  ])('a stored stateWrites that is %s is dropped alone; the lock waits and phases stay', (_name, stateWrites) => {
    const onlyWaits = conductorPassTimingOf(200, READINGS, undefined, undefined, undefined, { lockWaits: WAITS });
    const onlyWrites = conductorPassTimingOf(200, READINGS, undefined, undefined, undefined, { stateWrites: WRITES });
    expect(readConductorPassTiming({ ...plain(full), stateWrites })).toStrictEqual(onlyWaits);
    expect(readConductorPassTiming({ ...plain(full), lockWaits: stateWrites })).toStrictEqual(onlyWrites);
    expect((Object.prototype as unknown as Record<string, unknown>).polluted).toBeUndefined();
  });

  it.each([
    ['a string', '5'],
    ['a negative number', -1],
    ['a fraction', 1.5],
    ['an over-limit number', 1_000_000_001],
    ['null', null],
  ])('a stored per-phase field that is %s is dropped alone', (_name, value) => {
    const record = plain(full) as { phases: Record<string, unknown>[] };
    record.phases[1]!.stateWriteMs = value;
    const read = readConductorPassTiming(record)!;
    expect('stateWriteMs' in read.phases[1]!).toBe(false);
    expect(read.phases[1]).toMatchObject({ phase: 'gate-poll', ms: 100, stateReadMs: 11, lockWaitMs: 11 });
    expect(read.stateWrites).toEqual(WRITES);
  });

  it('building drops costs that hold a Proxy, a getter or a sparse list, runs neither trap nor getter, and keeps the timing', () => {
    let ran = 0;
    const count = (): undefined => { ran += 1; return undefined; };
    const listProxy = new Proxy([WRITES[0]], { get: count, ownKeys: () => { ran += 1; return []; } });
    const costsProxy = new Proxy({ stateWrites: WRITES }, { get: count, ownKeys: () => { ran += 1; return []; } });
    for (const costs of [
      costsProxy,
      { get stateWrites() { return count(); } },
      { stateWrites: listProxy, lockWaits: WAITS },
      { stateWrites: [{ file: 'attempts', get count() { return count(); }, totalMs: 1 }], lockWaits: WAITS },
      { stateWrites: new Array(1), lockWaits: WAITS },
      null,
    ]) {
      const timing = conductorPassTimingOf(200, READINGS, undefined, (v) => v === listProxy || v === costsProxy, undefined, costs as never);
      expect(timing).toStrictEqual(conductorPassTimingOf(200, READINGS));
    }
    expect(ran).toBe(0);
  });

  it('building drops a live list with an unknown file alone', () => {
    const costs = { stateWrites: [{ file: 'sessions', count: 1, totalMs: 1 }], lockWaits: WAITS } as never;
    expect(conductorPassTimingOf(200, READINGS, undefined, undefined, undefined, costs)).toStrictEqual(
      conductorPassTimingOf(200, READINGS, undefined, undefined, undefined, { lockWaits: WAITS }),
    );
  });
});
