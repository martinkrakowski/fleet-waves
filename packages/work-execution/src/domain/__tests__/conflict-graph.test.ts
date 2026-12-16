// WUO1: pure unit inventory and pairwise conflict graph for the suggest-only work-unit optimizer.
import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import { buildConflictGraph } from '../conflict-graph.js';
import {
  UNIT_INVENTORY_MAX_DEPS,
  UNIT_INVENTORY_MAX_PATHS,
  UNIT_INVENTORY_MAX_UNITS,
  buildUnitInventory,
} from '../unit-inventory.js';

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

function cloneUnits(units: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  return units.map((value) => ({
    ...value,
    ownedPaths: [...(value.ownedPaths as string[])],
    dependsOn: [...(value.dependsOn as string[])],
    seatHints: [...(value.seatHints as string[])],
  }));
}

describe('unit inventory and conflict graph', () => {
  it('builds deterministic sorted unit inventory from queued, active, parked, and merged units', () => {
    const input = [
      unit('b', { status: 'merged', tier: 0, venue: 'fleet', seatHints: ['seat-b', 'seat-c'], dependsOn: ['a'] }),
      unit('a-1', { status: 'parked', tier: 2, venue: 'fleet-waves' }),
      unit('B', { status: 'active', ownedPaths: ['apps/cli/src/**', 'docs/'] }),
      unit('a', { status: 'briefed' }),
      unit('c', { status: 'queued' }),
    ];
    const before = cloneUnits(input);

    const built = buildUnitInventory(input, types.isProxy);
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    expect(built.units.map((value) => value.id)).toEqual(['B', 'a', 'a-1', 'b', 'c']);
    expect(built.units.map((value) => value.status)).toEqual(['active', 'briefed', 'parked', 'merged', 'queued']);
    expect(built.units[0]).toEqual({
      id: 'B',
      repository: 'fleet-v2',
      ownedPaths: ['apps/cli/src/**', 'docs/'],
      dependsOn: [],
      tier: 1,
      venue: 'fleet-v2',
      seatHints: [],
      status: 'active',
      briefFile: 'briefs/B.md',
    });
    expect(built.units[3]).toEqual({
      id: 'b',
      repository: 'fleet-v2',
      ownedPaths: ['packages/b/src/'],
      dependsOn: ['a'],
      tier: 0,
      venue: 'fleet',
      seatHints: ['seat-b', 'seat-c'],
      status: 'merged',
      briefFile: 'briefs/b.md',
    });
    for (const value of built.units) {
      expect(Object.isFrozen(value)).toBe(true);
      expect(Object.isFrozen(value.ownedPaths)).toBe(true);
      expect(Object.isFrozen(value.dependsOn)).toBe(true);
      expect(Object.isFrozen(value.seatHints)).toBe(true);
    }
    // The input is neither mutated nor aliased, and the result is independent of input order.
    expect(input).toEqual(before);
    expect(Object.isFrozen(input[0])).toBe(false);
    const reversed = buildUnitInventory([...input].reverse(), types.isProxy);
    expect(reversed).toEqual(built);

    const empty = buildUnitInventory([], types.isProxy);
    expect(empty).toEqual({ ok: true, units: [] });
  });

  it('detects pairwise path conflicts using laneRunOwnedPathsOverlap including held active and parked runs', () => {
    const input = [
      unit('f', { ownedPaths: ['packages/shared/src/x.ts', 'docs/a.md'] }),
      unit('g', { ownedPaths: ['packages/shared/src/x.ts'] }),
      unit('p', { ownedPaths: ['apps/cli/src/**'], status: 'active' }),
      unit('q', { ownedPaths: ['apps/cli/src/bin.ts'], status: 'queued' }),
      unit('r', { ownedPaths: ['docs/a.md', 'tools/'], status: 'parked' }),
      unit('s', { ownedPaths: ['packages/shared/src/x.ts'], repository: 'other-repo' }),
      unit('t', { ownedPaths: ['tools/run.sh'], status: 'merged' }),
    ];

    const built = buildConflictGraph(input, types.isProxy);
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    expect(built.graph.units.map((value) => value.id)).toEqual(['f', 'g', 'p', 'q', 'r', 's', 't']);
    expect(built.graph.edges).toEqual([
      { unitA: 'f', unitB: 'g', sharedPaths: ['packages/shared/src/x.ts'], reason: 'owned-path-overlap' },
      { unitA: 'f', unitB: 'r', sharedPaths: ['docs/a.md'], reason: 'held-by-active-run' },
      { unitA: 'p', unitB: 'q', sharedPaths: [], reason: 'held-by-active-run' },
      { unitA: 'r', unitB: 't', sharedPaths: [], reason: 'held-by-active-run' },
    ]);
    expect(built.graph.conflictsByUnit).toEqual({
      f: ['g', 'r'],
      g: ['f'],
      p: ['q'],
      q: ['p'],
      r: ['f', 't'],
      s: [],
      t: ['r'],
    });
    expect(Object.isFrozen(built.graph)).toBe(true);
    expect(Object.isFrozen(built.graph.edges)).toBe(true);
    expect(Object.isFrozen(built.graph.edges[0])).toBe(true);
    expect(Object.isFrozen(built.graph.edges[0]?.sharedPaths)).toBe(true);
    expect(Object.isFrozen(built.graph.conflictsByUnit)).toBe(true);

    const reversed = buildConflictGraph([...input].reverse(), types.isProxy);
    expect(reversed).toEqual(built);
  });

  it('allows disjoint paths and shared append paths without reporting a conflict edge', () => {
    const input = [
      unit('a', { ownedPaths: ['packages/a/src/', 'yarn.lock', 'packages/work-execution/src/domain/index.ts'] }),
      unit('b', { ownedPaths: ['packages/b/src/', 'yarn.lock', 'packages/work-execution/src/domain/index.ts'] }),
      unit('c', { ownedPaths: ['packages/c/src/**', '.architecture/manifest.yaml'], status: 'active' }),
      unit('d', { ownedPaths: ['packages/d/src/file.ts', '.architecture/manifest.yaml'], status: 'parked' }),
      unit('e', { ownedPaths: ['packages/a/src/'], repository: 'other-repo' }),
    ];

    const built = buildConflictGraph(input, types.isProxy);
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    expect(built.graph.edges).toEqual([]);
    expect(built.graph.conflictsByUnit).toEqual({ a: [], b: [], c: [], d: [], e: [] });
    expect(Object.keys(built.graph.conflictsByUnit)).toEqual(['a', 'b', 'c', 'd', 'e']);

    // The same shared file does conflict once a glob reaches into it.
    const globbed = buildConflictGraph(
      [unit('a', { ownedPaths: ['yarn.lock'] }), unit('b', { ownedPaths: ['yarn.lock*'] })],
      types.isProxy,
    );
    expect(globbed.ok && globbed.graph.edges).toEqual([
      { unitA: 'a', unitB: 'b', sharedPaths: [], reason: 'owned-path-overlap' },
    ]);
  });

  it('refuses malformed and adversarial inputs across unit inventory and conflict graph without throwing or invoking getters', () => {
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
    const withGetter = (target: Record<string, unknown>, key: string): Record<string, unknown> => {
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
    const sparse = (): unknown[] => {
      const holes = new Array<unknown>(2);
      holes[0] = unit('a');
      return holes;
    };
    const sparsePaths = (): unknown[] => {
      const holes = new Array<unknown>(2);
      holes[0] = 'packages/a/src/';
      return holes;
    };
    const accessorElement = (): unknown[] => {
      const items: unknown[] = [unit('a')];
      Object.defineProperty(items, 0, {
        enumerable: true,
        configurable: true,
        get: () => {
          getterCalls += 1;
          throw new Error('getter must never run');
        },
      });
      return items;
    };
    const withHidden = (): Record<string, unknown> => {
      const copy = unit('a');
      Object.defineProperty(copy, 'hidden', { value: 1, enumerable: false });
      return copy;
    };
    const withSymbol = (): Record<string, unknown> => {
      const copy = unit('a');
      Object.defineProperty(copy, Symbol('k'), { value: 1, enumerable: true });
      return copy;
    };
    const polluted = (key: string): Record<string, unknown> => {
      const copy = unit('a');
      Object.defineProperty(copy, key, { value: 'x', enumerable: true, configurable: true, writable: true });
      return copy;
    };
    const manyUnits = (count: number, make: (index: number) => Record<string, unknown>): Record<string, unknown>[] =>
      Array.from({ length: count }, (_, index) => make(index));
    const lyingLength = { length: 2 ** 32 - 1, 0: unit('a') };
    const enormousSparse = new Array<unknown>(1_000_000);
    const unitProxy = new Proxy(unit('a'), countingHandler);
    const pathsProxy = new Proxy(['packages/a/src/'], countingHandler);
    const unitsProxy = new Proxy([unit('a')], countingHandler);
    class NotPlain {
      id = 'a';
    }

    const cases: Array<readonly [string, unknown]> = [
      ['null', null],
      ['undefined', undefined],
      ['number', 5],
      ['string', 'units'],
      ['plain object where an array is declared', { 0: unit('a'), length: 1 }],
      ['Set where an array is declared', new Set([unit('a')])],
      ['unit that is null', [null]],
      ['unit that is a string', ['a']],
      ['unit that is an array', [[unit('a')]]],
      ['class instance unit', [new NotPlain()]],
      ['ownedPaths string where an array is declared', [unit('a', { ownedPaths: 'packages/a/src/' })]],
      ['ownedPaths object where an array is declared', [unit('a', { ownedPaths: { 0: 'packages/a/src/' } })]],
      ['dependsOn null', [unit('a', { dependsOn: null })]],
      ['seatHints string', [unit('a', { seatHints: 'seat' })]],
      ['sparse units array', sparse()],
      ['sparse ownedPaths array', [unit('a', { ownedPaths: sparsePaths() })]],
      ['id number', [unit('a', { id: 5 })]],
      ['id empty', [unit('a', { id: '' })]],
      ['repository number', [unit('a', { repository: 5 })]],
      ['repository empty', [unit('a', { repository: '' })]],
      ['tier string', [unit('a', { tier: '1' })]],
      ['tier out of range', [unit('a', { tier: 3 })]],
      ['tier fractional', [unit('a', { tier: 0.5 })]],
      ['venue number', [unit('a', { venue: 1 })]],
      ['venue unknown', [unit('a', { venue: 'elsewhere' })]],
      ['status number', [unit('a', { status: 2 })]],
      ['status unknown', [unit('a', { status: 'done' })]],
      ['briefFile number', [unit('a', { briefFile: 7 })]],
      ['briefFile empty', [unit('a', { briefFile: '' })]],
      ['ownedPaths entry number', [unit('a', { ownedPaths: [5] })]],
      ['ownedPaths entry empty', [unit('a', { ownedPaths: [''] })]],
      ['ownedPaths entry with trailing space', [unit('a', { ownedPaths: ['packages/a/src/ '] })]],
      ['ownedPaths entry with leading space', [unit('a', { ownedPaths: [' packages/a/src/'] })]],
      ['ownedPaths dot-dot segment', [unit('a', { ownedPaths: ['packages/../secrets/'] })]],
      ['ownedPaths dot segment', [unit('a', { ownedPaths: ['packages/./a/'] })]],
      ['ownedPaths bare dot-dot', [unit('a', { ownedPaths: ['..'] })]],
      ['dependsOn entry number', [unit('a', { dependsOn: [1] })]],
      ['seatHints entry number', [unit('a', { seatHints: [1] })]],
      ['missing key', [(() => { const copy = unit('a'); delete copy.briefFile; return copy; })()]],
      ['extra key', [unit('a', { extra: true })]],
      ['duplicate id', [unit('a'), unit('a', { repository: 'other-repo' })]],
      ['throwing getter on a unit field', [withGetter(unit('a'), 'tier')]],
      ['throwing getter on a unit key that is absent from the schema', [withGetter(unit('a'), 'extra')]],
      ['throwing getter on a units array element', [accessorElement()]],
      ['proxy unit', [unitProxy]],
      ['proxy ownedPaths', [unit('a', { ownedPaths: pathsProxy })]],
      ['proxy units array', unitsProxy],
      ['array-like with a lying length', lyingLength],
      ['enormous sparse array', enormousSparse],
      ['__proto__ own key', [polluted('__proto__')]],
      ['constructor own key', [polluted('constructor')]],
      ['prototype own key', [polluted('prototype')]],
      ['__proto__ id', [unit('__proto__')]],
      ['constructor id', [unit('constructor')]],
      ['prototype id', [unit('prototype')]],
      ['non-enumerable key', [withHidden()]],
      ['symbol key', [withSymbol()]],
      ['too many units', manyUnits(UNIT_INVENTORY_MAX_UNITS + 1, (index) => unit(`u${index}`, { ownedPaths: [] }))],
      ['too many paths', [unit('a', { ownedPaths: Array.from({ length: UNIT_INVENTORY_MAX_PATHS + 1 }, (_, i) => `p/${i}`) })]],
      ['too many dependencies', [unit('a', { dependsOn: Array.from({ length: UNIT_INVENTORY_MAX_DEPS + 1 }, (_, i) => `d${i}`) })]],
      ['too long string', [unit('a', { briefFile: 'x'.repeat(257) })]],
      ['too many keys', [{ ...unit('a'), k10: 1, k11: 2, k12: 3, k13: 4 }]],
      ['too many nodes', manyUnits(300, (index) => unit(`n${index}`, { ownedPaths: [], dependsOn: Array.from({ length: 30 }, (_, i) => `d${i}`) }))],
      ['nested array in ownedPaths', [unit('a', { ownedPaths: [['packages/a/src/']] })]],
      ['non-finite tier', [unit('a', { tier: Number.NaN })]],
      ['bigint tier', [unit('a', { tier: 1n })]],
      ['function field', [unit('a', { briefFile: () => 'x' })]],
    ];

    // A valid positive control: a constant refusal could not pass both halves.
    expect(buildUnitInventory([unit('a')], types.isProxy).ok).toBe(true);
    expect(buildConflictGraph([unit('a')], types.isProxy).ok).toBe(true);

    for (const [label, input] of cases) {
      expect(() => buildUnitInventory(input, types.isProxy), `inventory ${label}`).not.toThrow();
      expect(() => buildConflictGraph(input, types.isProxy), `graph ${label}`).not.toThrow();
      expect(buildUnitInventory(input, types.isProxy), `inventory ${label}`).toEqual(INVALID);
      expect(buildConflictGraph(input, types.isProxy), `graph ${label}`).toEqual(INVALID);
    }
    expect(getterCalls).toBe(0);
    expect(trapCalls).toBe(0);

    // A detector that is present but not a function cannot vouch for anything.
    expect(buildUnitInventory([unit('a')], 'nope' as never)).toEqual(INVALID);
    expect(buildConflictGraph([unit('a')], 'nope' as never)).toEqual(INVALID);
    // A detector that throws is a refusal, never an escape.
    const throwing = (): boolean => {
      throw new Error('detector');
    };
    expect(buildUnitInventory([unit('a')], throwing)).toEqual(INVALID);
    expect(buildConflictGraph([unit('a')], throwing)).toEqual(INVALID);

    // An omitted detector cannot vouch that the input is not a Proxy, so the one-argument call refuses —
    // including on a Proxy wrapping a valid-looking record — instead of walking it with a no-op detector.
    const silentHandler: ProxyHandler<object> = {
      get: () => {
        trapCalls += 1;
        return undefined;
      },
      ownKeys: () => {
        trapCalls += 1;
        return [];
      },
    };
    expect(buildUnitInventory([unit('a')])).toEqual(INVALID);
    expect(buildConflictGraph([unit('a')])).toEqual(INVALID);
    expect(buildUnitInventory(new Proxy([unit('a')], silentHandler))).toEqual(INVALID);
    expect(buildConflictGraph(new Proxy([unit('a')], silentHandler))).toEqual(INVALID);
    expect(trapCalls).toBe(0);

    // The boundary values are accepted: exactly the maximum paths and dependencies.
    const atLimits = unit('a', {
      ownedPaths: Array.from({ length: UNIT_INVENTORY_MAX_PATHS }, (_, i) => `p/${i}`),
      dependsOn: Array.from({ length: UNIT_INVENTORY_MAX_DEPS }, (_, i) => `d${i}`),
      briefFile: 'x'.repeat(256),
    });
    expect(buildUnitInventory([atLimits], types.isProxy).ok).toBe(true);
  });
});
