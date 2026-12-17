// WUO2: pure wave planner for the suggest-only work-unit optimizer.
import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import { WAVE_PLANNER_MAX_SLOTS, planWaves } from '../wave-planner.js';

const INVALID = { ok: false, reason: 'invalid-input' };

function unit(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    repository: 'fleet-v2',
    ownedPaths: [`packages/${id}/src/`],
    dependsOn: [],
    tier: 1,
    venue: 'fleet-v2',
    seatHints: [],
    status: 'queued',
    briefFile: `briefs/${id}.md`,
    ...overrides,
  };
}

function envelope(units: unknown, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { units, freeSlots: 8, criticalPath: [], scores: [], ...overrides };
}

function plan(input: unknown) {
  const result = planWaves(input, types.isProxy);
  if (!result.ok) {
    throw new Error('expected a plan');
  }
  return result.plan;
}

function waveIds(input: unknown): string[][] {
  return plan(input).waves.map((wave) => [...wave.unitIds]);
}

describe('wave planner', () => {
  it('places every admissible unit in wave 1 up to the free slot cap with critical-path units first', () => {
    const units = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => unit(id));
    const result = plan(
      envelope(units, {
        freeSlots: 3,
        criticalPath: ['e', 'c'],
        scores: [{ unitId: 'b', score: 5 }],
      }),
    );

    expect(result.assumedFreeSlots).toBe(3);
    expect(result.waves[0]?.unitIds).toEqual(['e', 'c', 'b']);
    expect(result.waves[0]?.prerequisites).toEqual([]);
    expect(result.waves[1]?.unitIds).toEqual(['a', 'd', 'f']);
    expect(result.waves.length).toBe(2);
    expect(result.held).toEqual([]);
    expect(result.blocked).toEqual([]);

    const wide = plan(envelope(units, { freeSlots: 64 }));
    expect(wide.waves.map((wave) => wave.unitIds)).toEqual([['a', 'b', 'c', 'd', 'e', 'f']]);
    expect(WAVE_PLANNER_MAX_SLOTS).toBe(64);
  });

  it('defers units that conflict with held active or parked paths and names the blocking unit', () => {
    const units = [
      unit('holder-active', { status: 'active', ownedPaths: ['packages/shared/src/'] }),
      unit('holder-parked', { status: 'parked', ownedPaths: ['apps/cli/src/'] }),
      unit('hit-active', { ownedPaths: ['packages/shared/src/plain-data-snapshot.ts'] }),
      unit('hit-parked', { status: 'briefed', ownedPaths: ['apps/cli/src/bin.ts'] }),
      unit('free', { ownedPaths: ['docs/'] }),
      unit('after-hit', { dependsOn: ['hit-active'], ownedPaths: ['docs/other/'] }),
      unit('on-held', { dependsOn: ['holder-parked'], ownedPaths: ['tools/'] }),
    ];
    const result = plan(envelope(units));

    expect(result.held).toEqual(['holder-active', 'holder-parked']);
    expect(result.waves.map((wave) => wave.unitIds)).toEqual([['free']]);
    expect(result.blocked).toEqual([
      { unitId: 'after-hit', reason: 'held-unit', blockedBy: 'hit-active' },
      { unitId: 'hit-active', reason: 'held-unit', blockedBy: 'holder-active' },
      { unitId: 'hit-parked', reason: 'held-unit', blockedBy: 'holder-parked' },
      { unitId: 'on-held', reason: 'held-unit', blockedBy: 'holder-parked' },
    ]);
  });

  it('orders waves after prerequisites and reports unresolved dependencies as blocked', () => {
    const units = [
      unit('m', { status: 'merged' }),
      unit('b', { dependsOn: ['m'] }),
      unit('c', { dependsOn: ['b'] }),
      unit('d', { dependsOn: ['ghost'] }),
      unit('e', { dependsOn: ['f'] }),
      unit('f', { dependsOn: ['e'] }),
      unit('g', { dependsOn: ['e'] }),
      unit('h', { dependsOn: ['d'] }),
      unit('u1', { ownedPaths: ['shared/area/'] }),
      unit('u2', { ownedPaths: ['shared/area/file.ts'] }),
    ];
    const result = plan(envelope(units, { criticalPath: ['u1', 'u2'] }));

    expect(result.waves).toEqual([
      { index: 1, unitIds: ['u1', 'b'], prerequisites: [] },
      { index: 2, unitIds: ['u2', 'c'], prerequisites: ['b', 'u1'] },
    ]);
    expect(result.blocked).toEqual([
      { unitId: 'd', reason: 'unknown-dependency', blockedBy: 'ghost' },
      { unitId: 'e', reason: 'dependency-cycle', blockedBy: 'f' },
      { unitId: 'f', reason: 'dependency-cycle', blockedBy: 'e' },
      { unitId: 'g', reason: 'dependency-cycle', blockedBy: 'e' },
      { unitId: 'h', reason: 'unknown-dependency', blockedBy: 'd' },
    ]);
    expect(result.held).toEqual([]);

    const none = plan(envelope([unit('a'), unit('b', { dependsOn: ['a'] }), unit('h', { status: 'active' })], { freeSlots: 0 }));
    expect(none.waves).toEqual([]);
    expect(none.assumedFreeSlots).toBe(0);
    expect(none.held).toEqual(['h']);
    expect(none.blocked).toEqual([
      { unitId: 'a', reason: 'no-capacity' },
      { unitId: 'b', reason: 'no-capacity' },
    ]);
  });

  it('ranks critical-path units first then higher WO2 score then id', () => {
    const units = ['a', 'b', 'c', 'd'].map((id) => unit(id));
    const order = waveIds(
      envelope(units, {
        freeSlots: 1,
        criticalPath: ['d', 'a'],
        scores: [
          { unitId: 'c', score: 2 },
          { unitId: 'b', score: 2 },
          { unitId: 'a', score: -4 },
          { unitId: 'd', score: 100 },
        ],
      }),
    ).flat();
    expect(order).toEqual(['d', 'a', 'b', 'c']);

    const scored = waveIds(
      envelope(['x', 'y', 'z'].map((id) => unit(id)), {
        freeSlots: 1,
        scores: [
          { unitId: 'x', score: 1 },
          { unitId: 'y', score: 3 },
          { unitId: 'ghost', score: 9 },
        ],
      }),
    ).flat();
    expect(scored).toEqual(['y', 'x', 'z']);

    const missing = waveIds(
      envelope(['p', 'q'].map((id) => unit(id)), { freeSlots: 1, scores: [{ unitId: 'q', score: -1 }] }),
    ).flat();
    expect(missing).toEqual(['p', 'q']);
  });

  it('is deterministic, frozen and leaves its input untouched', () => {
    const input = envelope([unit('b'), unit('a', { dependsOn: ['b'] })], { criticalPath: ['b'] });
    const before = JSON.stringify(input);
    const first = planWaves(input, types.isProxy);
    const second = planWaves(JSON.parse(before), types.isProxy);

    expect(JSON.stringify(input)).toBe(before);
    expect(first).toEqual(second);
    expect(first.ok && Object.isFrozen(first.plan)).toBe(true);
    expect(first.ok && Object.isFrozen(first.plan.waves)).toBe(true);
    expect(first.ok && Object.isFrozen(first.plan.waves[0])).toBe(true);
    expect(first.ok && Object.isFrozen(first.plan.waves[0]?.unitIds)).toBe(true);
    expect(first.ok && first.plan.waves.map((wave) => wave.unitIds)).toEqual([['b'], ['a']]);
    expect(first.ok && first.plan.waves[1]?.prerequisites).toEqual(['b']);

    const reversed = planWaves(envelope([unit('a', { dependsOn: ['b'] }), unit('b')], { criticalPath: ['b'] }), types.isProxy);
    expect(reversed).toEqual(first);
  });

  it('refuses malformed and adversarial inputs for the wave planner without throwing or invoking getters', () => {
    let getterCalls = 0;
    let trapCalls = 0;
    const countingHandler: ProxyHandler<object> = {
      get: () => {
        trapCalls += 1;
        return undefined;
      },
      getOwnPropertyDescriptor: () => {
        trapCalls += 1;
        return undefined;
      },
      ownKeys: () => {
        trapCalls += 1;
        return [];
      },
      getPrototypeOf: () => {
        trapCalls += 1;
        return null;
      },
      has: () => {
        trapCalls += 1;
        return false;
      },
    };
    const throwingGetter = (target: Record<string, unknown>, key: string): Record<string, unknown> => {
      const copy = { ...target };
      Object.defineProperty(copy, key, {
        enumerable: true,
        configurable: true,
        get: () => {
          getterCalls += 1;
          throw new Error('getter must never run');
        },
      });
      return copy;
    };
    const polluted = (key: string): Record<string, unknown> => {
      const copy = envelope([unit('a')]);
      Object.defineProperty(copy, key, { value: 'x', enumerable: true, configurable: true, writable: true });
      return copy;
    };
    const holes = (): unknown[] => {
      const items = new Array<unknown>(2);
      items[0] = 'a';
      return items;
    };
    const unitHoles = (): unknown[] => {
      const items = new Array<unknown>(2);
      items[0] = unit('a');
      return items;
    };
    const many = (count: number): Record<string, unknown>[] =>
      Array.from({ length: count }, (_, index) => unit(`u${index}`, { ownedPaths: [] }));
    class NotPlain {
      units = [unit('a')];
      freeSlots = 1;
      criticalPath = [];
      scores = [];
    }

    const cases: Array<readonly [string, unknown]> = [
      ['null', null],
      ['undefined', undefined],
      ['number', 5],
      ['string', 'envelope'],
      ['array envelope', [unit('a')]],
      ['class instance envelope', new NotPlain()],
      ['missing key', { units: [unit('a')], freeSlots: 1, criticalPath: [] }],
      ['extra key', envelope([unit('a')], { extra: 1 })],
      ['units object where an array is declared', envelope({ 0: unit('a'), length: 1 })],
      ['units Set where an array is declared', envelope(new Set([unit('a')]))],
      ['units string', envelope('a')],
      ['criticalPath object where an array is declared', envelope([unit('a')], { criticalPath: { 0: 'a', length: 1 } })],
      ['criticalPath string', envelope([unit('a')], { criticalPath: 'a' })],
      ['scores object where an array is declared', envelope([unit('a')], { scores: { unitId: 'a', score: 1 } })],
      ['sparse units array', envelope(unitHoles())],
      ['sparse criticalPath array', envelope([unit('a')], { criticalPath: holes() })],
      ['sparse scores array', envelope([unit('a')], { scores: holes() })],
      ['freeSlots string', envelope([unit('a')], { freeSlots: '3' })],
      ['freeSlots null', envelope([unit('a')], { freeSlots: null })],
      ['freeSlots negative', envelope([unit('a')], { freeSlots: -1 })],
      ['freeSlots above the cap', envelope([unit('a')], { freeSlots: WAVE_PLANNER_MAX_SLOTS + 1 })],
      ['freeSlots fractional', envelope([unit('a')], { freeSlots: 1.5 })],
      ['freeSlots NaN', envelope([unit('a')], { freeSlots: Number.NaN })],
      ['freeSlots infinite', envelope([unit('a')], { freeSlots: Number.POSITIVE_INFINITY })],
      ['criticalPath entry number', envelope([unit('a')], { criticalPath: [1] })],
      ['criticalPath entry empty', envelope([unit('a')], { criticalPath: [''] })],
      ['criticalPath entry object', envelope([unit('a')], { criticalPath: [{ unitId: 'a' }] })],
      ['criticalPath duplicate', envelope([unit('a')], { criticalPath: ['a', 'a'] })],
      ['scores entry string', envelope([unit('a')], { scores: ['a'] })],
      ['scores entry null', envelope([unit('a')], { scores: [null] })],
      ['scores unitId number', envelope([unit('a')], { scores: [{ unitId: 1, score: 1 }] })],
      ['scores unitId empty', envelope([unit('a')], { scores: [{ unitId: '', score: 1 }] })],
      ['scores score string', envelope([unit('a')], { scores: [{ unitId: 'a', score: '1' }] })],
      ['scores score NaN', envelope([unit('a')], { scores: [{ unitId: 'a', score: Number.NaN }] })],
      ['scores score infinite', envelope([unit('a')], { scores: [{ unitId: 'a', score: Number.POSITIVE_INFINITY }] })],
      ['scores entry missing score', envelope([unit('a')], { scores: [{ unitId: 'a' }] })],
      ['scores entry extra key', envelope([unit('a')], { scores: [{ unitId: 'a', score: 1, note: 'x' }] })],
      ['scores duplicate unit', envelope([unit('a')], { scores: [{ unitId: 'a', score: 1 }, { unitId: 'a', score: 2 }] })],
      ['duplicate unit id', envelope([unit('a'), unit('a', { repository: 'other-repo' })])],
      ['unit that is null', envelope([null])],
      ['unit status unknown', envelope([unit('a', { status: 'done' })])],
      ['unit id number', envelope([unit('a', { id: 5 })])],
      ['throwing getter on the envelope', throwingGetter(envelope([unit('a')]), 'freeSlots')],
      ['throwing getter on a unit', envelope([throwingGetter(unit('a'), 'tier')])],
      ['proxy envelope', new Proxy(envelope([unit('a')]), countingHandler)],
      ['proxy units array', envelope(new Proxy([unit('a')], countingHandler))],
      ['proxy unit', envelope([new Proxy(unit('a'), countingHandler)])],
      ['proxy criticalPath', envelope([unit('a')], { criticalPath: new Proxy(['a'], countingHandler) })],
      ['proxy scores entry', envelope([unit('a')], { scores: [new Proxy({ unitId: 'a', score: 1 }, countingHandler)] })],
      ['array-like units with a lying length', envelope({ length: 2 ** 32 - 1, 0: unit('a') })],
      ['enormous sparse units array', envelope(new Array<unknown>(1_000_000))],
      ['enormous sparse criticalPath array', envelope([unit('a')], { criticalPath: new Array<unknown>(1_000_000) })],
      ['__proto__ own key', polluted('__proto__')],
      ['constructor own key', polluted('constructor')],
      ['prototype own key', polluted('prototype')],
      ['__proto__ unit id', envelope([unit('__proto__')])],
      ['constructor unit id', envelope([unit('constructor')])],
      ['prototype unit id', envelope([unit('prototype')])],
      ['too many units', envelope(many(513))],
      ['too many paths', envelope([unit('a', { ownedPaths: Array.from({ length: 257 }, (_, i) => `p/${i}`) })])],
      ['too many dependencies', envelope([unit('a', { dependsOn: Array.from({ length: 65 }, (_, i) => `d${i}`) })])],
      ['too long string', envelope([unit('a', { briefFile: 'x'.repeat(257) })])],
      ['too many criticalPath entries', envelope([unit('a')], { criticalPath: Array.from({ length: 513 }, (_, i) => `c${i}`) })],
      ['too many nodes', envelope(Array.from({ length: 400 }, (_, i) => unit(`n${i}`, { ownedPaths: [], dependsOn: Array.from({ length: 50 }, (_, j) => `d${j}`) })))],
      ['function field', envelope([unit('a', { briefFile: () => 'x' })])],
    ];

    // A valid positive control: a constant refusal could not pass both halves.
    expect(planWaves(envelope([unit('a')]), types.isProxy).ok).toBe(true);

    for (const [label, input] of cases) {
      expect(() => planWaves(input, types.isProxy), label).not.toThrow();
      expect(planWaves(input, types.isProxy), label).toEqual(INVALID);
    }
    expect(getterCalls).toBe(0);
    expect(trapCalls).toBe(0);

    // A missing, non-function or throwing detector cannot vouch for anything.
    expect(planWaves(envelope([unit('a')]))).toEqual(INVALID);
    expect(planWaves(envelope([unit('a')]), 'nope' as never)).toEqual(INVALID);
    expect(
      planWaves(envelope([unit('a')]), () => {
        throw new Error('detector');
      }),
    ).toEqual(INVALID);
    // A refusal never echoes the input.
    expect(JSON.stringify(planWaves(envelope([unit('secret-id', { status: 'done' })]), types.isProxy))).not.toContain('secret');
  });
});
