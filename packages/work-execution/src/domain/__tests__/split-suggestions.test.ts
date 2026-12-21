import { types } from 'node:util';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { planAutoSplit } from '../fan-out.js';
import { packStemGroups, suggestSplits } from '../split-suggestions.js';

const partitionCheck = vi.hoisted(() => ({ calls: 0, reject: false }));

vi.mock('../fan-out.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../fan-out.js')>();
  return {
    ...actual,
    planAutoSplit: (...args: Parameters<typeof actual.planAutoSplit>) => {
      partitionCheck.calls += 1;
      if (partitionCheck.reject) {
        return { kind: 'split-overlap' } as ReturnType<typeof actual.planAutoSplit>;
      }
      return actual.planAutoSplit(...args);
    },
  };
});

type UnitStatus = 'queued' | 'briefed' | 'active' | 'parked' | 'merged';

function unit(
  id: string,
  ownedPaths: readonly string[],
  status: UnitStatus = 'queued',
  dependsOn: readonly string[] = [],
): Record<string, unknown> {
  return {
    id,
    repository: 'fleet-waves',
    ownedPaths,
    dependsOn,
    tier: 2,
    venue: 'fleet-waves',
    seatHints: [],
    status,
    briefFile: `.lane/${id}.md`,
  };
}

function input(
  units: unknown,
  parkCounts: readonly unknown[] = [],
  maxOwnedFiles: number | undefined = 3,
): Record<string, unknown> {
  return {
    units,
    parkCounts,
    limits: maxOwnedFiles === undefined ? {} : { maxOwnedFiles },
  };
}

describe('suggestSplits', () => {
  beforeEach(() => {
    partitionCheck.calls = 0;
    partitionCheck.reject = false;
  });

  it('partitions an oversized unit into disjoint parts that cover every owned path exactly once', () => {
    const ownedPaths = ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts'];
    const result = suggestSplits(input([unit('unit1', ownedPaths)]), types.isProxy);

    expect(result).toMatchObject({
      ok: true,
      suggestions: [
        {
          unitId: 'unit1',
          reasons: ['too-many-owned-files'],
          parts: [
            {
              partId: 'unit1a',
              ownedPaths: ['src/a.ts', 'src/b.ts'],
              landsAfter: [],
            },
            {
              partId: 'unit1b',
              ownedPaths: ['src/c.ts', 'src/d.ts'],
              landsAfter: ['unit1a'],
            },
          ],
          mergeOrder: ['unit1a', 'unit1b'],
        },
      ],
      unsplittable: [],
    });
    expect(partitionCheck.calls).toBe(1);
  });

  it('keeps a test file with its source file when both are owned', () => {
    const ownedPaths = ['src/x.test.ts', 'src/x.test0.ts', 'src/x.ts'];
    const result = suggestSplits(input([unit('unit1', ownedPaths)], [], 2), types.isProxy);

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.suggestions).toHaveLength(1);
    const suggestion = result.suggestions[0];
    expect(suggestion?.parts[0]?.ownedPaths).toEqual(['src/x.test.ts', 'src/x.ts']);
    expect(suggestion?.parts[1]?.ownedPaths).toEqual(['src/x.test0.ts']);
  });

  it('reports a small repeatedly parked unit as fewer-than-two-parts with reason repeated-parks', () => {
    const result = suggestSplits(
      input([unit('unit1', ['src/only.ts'])], [{ unitId: 'unit1', parkCount: 3 }]),
      types.isProxy,
    );

    expect(result).toMatchObject({
      ok: true,
      suggestions: [],
      unsplittable: [
        {
          unitId: 'unit1',
          reasons: ['repeated-parks'],
          unsplittable: 'fewer-than-two-parts',
        },
      ],
    });
    expect(partitionCheck.calls).toBe(0);
  });

  it('leaves a unit within the rules unsplit', () => {
    const result = suggestSplits(
      input([unit('unit1', ['src/one.ts', 'src/two.ts', 'src/three.ts'])], [], undefined),
      types.isProxy,
    );

    expect(result).toEqual({ ok: true, suggestions: [], unsplittable: [], parkCountUnknown: ['unit1'] });
    expect(partitionCheck.calls).toBe(0);
  });

  it('reports a unit that cannot be split into two parts without calling the partition check', () => {
    const fewerThanTwo = suggestSplits(
      input([unit('unit1', ['src/only.ts'])], [{ unitId: 'unit1', parkCount: 4 }]),
      types.isProxy,
    );

    expect(fewerThanTwo.ok).toBe(true);
    if (!fewerThanTwo.ok) {
      return;
    }
    expect(fewerThanTwo.unsplittable).toEqual([
      {
        unitId: 'unit1',
        reasons: ['repeated-parks'],
        unsplittable: 'fewer-than-two-parts',
      },
    ]);
    expect(partitionCheck.calls).toBe(0);

    const exceedsCap = suggestSplits(
      input(
        [unit('unit2', ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts'])],
        [],
        1,
      ),
      types.isProxy,
    );
    expect(exceedsCap.ok).toBe(true);
    if (!exceedsCap.ok) {
      return;
    }
    expect(exceedsCap.unsplittable).toEqual([
      {
        unitId: 'unit2',
        reasons: ['too-many-owned-files'],
        unsplittable: 'exceeds-sub-lane-cap',
      },
    ]);
    expect(partitionCheck.calls).toBe(0);
  });

  it('refuses a stem group larger than maxOwnedFiles with a named reason', () => {
    const ownedPaths = [
      'src/feature.ts',
      'src/feature.test.ts',
      'src/feature.spec.ts',
      'src/__tests__/feature.ts',
    ];
    const result = suggestSplits(input([unit('unit1', ownedPaths)]), types.isProxy);

    expect(result).toMatchObject({
      ok: true,
      suggestions: [],
      unsplittable: [
        {
          unitId: 'unit1',
          reasons: ['too-many-owned-files'],
          unsplittable: 'stem-group-too-large',
        },
      ],
    });
    expect(partitionCheck.calls).toBe(0);
  });

  it('emits parts that FANOUT\'s partition check accepts', () => {
    const ownedPaths = ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts'];
    const result = suggestSplits(input([unit('unit1', ownedPaths)]), types.isProxy);

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const suggestion = result.suggestions[0];
    expect(suggestion).toBeDefined();
    if (suggestion === undefined) {
      return;
    }
    const checked = planAutoSplit(
      {
        parentOwnedPaths: ownedPaths,
        parts: suggestion.parts.map((part) => ({
          partId: part.partId,
          ownedPaths: part.ownedPaths,
          landsAfter: part.landsAfter,
        })),
      },
      types.isProxy,
    );
    expect(checked.kind).toBe('ok');
    if (checked.kind === 'ok') {
      expect(checked.mergeOrder).toEqual(suggestion.mergeOrder);
    }
  });

  it('exposes the suggestion parts as a frozen array so no part can be dropped', () => {
    const ownedPaths = ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts'];
    const result = suggestSplits(input([unit('unit1', ownedPaths)]), types.isProxy);

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const suggestion = result.suggestions[0];
    expect(suggestion).toBeDefined();
    if (suggestion === undefined) {
      return;
    }

    expect(Object.isFrozen(suggestion.parts)).toBe(true);
    const removable = suggestion.parts as unknown as unknown[];
    expect(() => removable.pop()).toThrow(TypeError);
    expect(suggestion.parts.map((part) => part.partId)).toEqual(suggestion.mergeOrder);
  });

  it('splits a unit into three parts with a landing chain and a merge order the partition check produced', () => {
    const ownedPaths = ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts', 'src/e.ts'];
    const result = suggestSplits(input([unit('unit1', ownedPaths)], [], 2), types.isProxy);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.suggestions).toHaveLength(1);
    const [suggestion] = result.suggestions;
    expect(suggestion?.parts.map((part) => part.partId)).toEqual(['unit1a', 'unit1b', 'unit1c']);
    expect(suggestion?.parts.map((part) => part.ownedPaths)).toEqual([
      ['src/a.ts', 'src/b.ts'],
      ['src/c.ts', 'src/d.ts'],
      ['src/e.ts'],
    ]);
    expect(suggestion?.parts.map((part) => part.landsAfter)).toEqual([[], ['unit1a'], ['unit1b']]);
    expect(suggestion?.mergeOrder).toEqual(['unit1a', 'unit1b', 'unit1c']);
    expect(partitionCheck.calls).toBe(1);
  });

  it('reports a partition the check rejects as partition-rejected and suggests nothing for it', () => {
    partitionCheck.reject = true;
    const result = suggestSplits(
      input([unit('unit1', ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts'])]),
      types.isProxy,
    );
    expect(result).toEqual({
      ok: true,
      suggestions: [],
      unsplittable: [{ unitId: 'unit1', reasons: ['too-many-owned-files'], unsplittable: 'partition-rejected' }],
      parkCountUnknown: ['unit1'],
    });
    expect(partitionCheck.calls).toBe(1);
  });

  it('judges several units in unit id order and lists the ones without a park count as unknown, not zero', () => {
    const four = ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts'];
    const result = suggestSplits(
      input(
        // Deliberately not in unit id order.
        [
          unit('unit6', four),
          unit('unit5', ['src/one.ts']),
          unit('unit4', four, 'merged'),
          unit('unit3', ['src/only.ts']),
          unit('unit2', four),
          unit('unit1', ['src/x.ts', 'src/y.ts'], 'queued'),
        ],
        [{ unitId: 'unit5', parkCount: 4 }, { unitId: 'unit3', parkCount: 3 }, { unitId: 'unit1', parkCount: 0 }],
      ),
      types.isProxy,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.suggestions.map((suggestion) => suggestion.unitId)).toEqual(['unit2', 'unit6']);
    expect(result.unsplittable).toEqual([
      { unitId: 'unit3', reasons: ['repeated-parks'], unsplittable: 'fewer-than-two-parts' },
      { unitId: 'unit5', reasons: ['repeated-parks'], unsplittable: 'fewer-than-two-parts' },
    ]);
    // unit1, unit3 and unit5 have a recorded count; unit2 and unit6 have no entry, and the merged unit4 is not judged.
    expect(result.parkCountUnknown).toEqual(['unit2', 'unit6']);
  });

  it('gives a unit whose part id is already another unit an unsplittable code instead of a colliding suggestion', () => {
    const four = ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts'];
    const result = suggestSplits(
      input([unit('unit1', four), unit('unit1a', ['src/other.ts'])]),
      types.isProxy,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.suggestions).toEqual([]);
    expect(result.unsplittable).toEqual([
      { unitId: 'unit1', reasons: ['too-many-owned-files'], unsplittable: 'part-id-collision' },
    ]);
    expect(partitionCheck.calls).toBe(0);
  });

  it('never suggests a split for an active unit and says so', () => {
    const four = ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts'];
    const result = suggestSplits(
      input([unit('unit1', four, 'active'), unit('unit2', four, 'queued')], [{ unitId: 'unit1', parkCount: 0 }, { unitId: 'unit2', parkCount: 0 }]),
      types.isProxy,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.suggestions.map((suggestion) => suggestion.unitId)).toEqual(['unit2']);
    expect(result.unsplittable).toEqual([
      { unitId: 'unit1', reasons: ['too-many-owned-files'], unsplittable: 'active-unit' },
    ]);
    expect(partitionCheck.calls).toBe(1);
  });

  // A stem group of `size` paths: files sharing one stem, so they always stay in one part.
  const STEM_FILES = ['ts', 'tsx', 'js', 'mjs', 'test.ts', 'spec.ts', 'cjs', 'test.tsx', 'spec.tsx', 'json'];
  const stemGroup = (name: string, size: number): string[] =>
    STEM_FILES.slice(0, size).map((extension) => `src/${name}.${extension}`);
  const groupsOf = (sizes: readonly number[]): string[] => sizes.flatMap((size, index) => stemGroup(`g${String(index).padStart(2, '0')}`, size));

  it('finds a three-part split that next-fit packing misses (stem groups of 2, 2, 1, 2, 1, 1 with a limit of 3)', () => {
    const result = suggestSplits(input([unit('unit1', groupsOf([2, 2, 1, 2, 1, 1]))], [], 3), types.isProxy);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.unsplittable).toEqual([]);
    const [suggestion] = result.suggestions;
    expect(suggestion?.parts).toHaveLength(3);
    expect(suggestion?.parts.map((part) => part.ownedPaths.length)).toEqual([3, 3, 3]);
    expect(partitionCheck.calls).toBe(1);
  });

  it('finds a split only the exact search reaches, and keeps every stem group whole', () => {
    // First-fit decreasing strands the last 2-group here; a perfect 10 / 10 / 10 packing exists.
    const sizes = [6, 6, 2, 3, 4, 2, 2, 3, 2];
    const result = suggestSplits(input([unit('unit1', groupsOf(sizes))], [], 10), types.isProxy);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.suggestions).toHaveLength(1);
    const parts = result.suggestions[0]?.parts ?? [];
    expect(parts.map((part) => part.ownedPaths.length)).toEqual([10, 10, 10].slice(0, parts.length));
    // No stem group is split across parts.
    for (const part of parts) {
      const stems = new Set(part.ownedPaths.map((path) => path.slice(0, 'src/gNN'.length)));
      for (const stem of stems) {
        const everywhere = parts.filter((other) => other.ownedPaths.some((path) => path.startsWith(stem)));
        expect(everywhere).toHaveLength(1);
      }
    }
  });

  it('proves a split impossible and says exceeds-sub-lane-cap only then', () => {
    // Four stem groups of 2 with a limit of 3: each part holds at most one of them.
    const result = suggestSplits(input([unit('unit1', groupsOf([2, 2, 2, 2]))], [], 3), types.isProxy);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.suggestions).toEqual([]);
    expect(result.unsplittable).toEqual([
      { unitId: 'unit1', reasons: ['too-many-owned-files'], unsplittable: 'exceeds-sub-lane-cap' },
    ]);
    expect(partitionCheck.calls).toBe(0);
  });

  it('prefers the fewest parts, then the most even split', () => {
    // Six paths in groups of 2, 2, 1, 1 with a limit of 4: two parts of 3 (not 4 and 2, not three parts).
    const result = suggestSplits(input([unit('unit1', groupsOf([2, 2, 1, 1]))], [], 4), types.isProxy);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const parts = result.suggestions[0]?.parts ?? [];
    expect(parts.map((part) => part.ownedPaths.length)).toEqual([3, 3]);
  });

  it('chooses the most even split by comparing the sorted part sizes as a whole (4, 3, 2, 1 with a limit of 4 gives 4, 3, 3)', () => {
    const groups = [4, 3, 2, 1].map((size, index) => {
      const paths = stemGroup(`g${index}`, size);
      return { firstPath: paths[0] as string, paths };
    });
    const packed = packStemGroups(groups, 4);
    expect(packed.kind).toBe('ok');
    if (packed.kind !== 'ok') return;
    expect(packed.searchLimitReached).toBeUndefined();
    expect(packed.parts.map((part) => part.length).sort((left, right) => right - left)).toEqual([4, 3, 3]);
  });

  it('returns the best split found so far with a flag when the step limit is reached after one was found', () => {
    const groups = [4, 3, 2, 1].map((size, index) => {
      const paths = stemGroup(`g${index}`, size);
      return { firstPath: paths[0] as string, paths };
    });
    const results = Array.from({ length: 60 }, (_, index) => packStemGroups(groups, 4, index + 1));
    const flagged = results.filter((result) => result.kind === 'ok' && result.searchLimitReached === true);
    expect(flagged.length).toBeGreaterThan(0);
    // Before any split is found the answer is undecided, never a claim that none exists.
    expect(results[0]).toEqual({ kind: 'undecided' });
    for (const result of results) {
      if (result.kind !== 'ok') continue;
      const covered = result.parts.flat().sort();
      expect(covered).toEqual(groups.flatMap((group) => group.paths).sort());
      expect(result.parts.every((part) => part.length <= 4)).toBe(true);
    }
    expect(results.at(-1)).toMatchObject({ kind: 'ok' });
  });


  it('reports split-undecided, never a claim that none exists, when the search step limit is reached', () => {
    const groups = [6, 6, 2, 3, 4, 2, 2, 3, 2].map((size, index) => {
      const paths = stemGroup(`g${index}`, size);
      return { firstPath: paths[0] as string, paths };
    });
    expect(packStemGroups(groups, 10, 1)).toEqual({ kind: 'undecided' });
    expect(packStemGroups(groups, 10).kind).toBe('ok');
    expect(packStemGroups([{ firstPath: 'a', paths: ['a', 'b'] }, { firstPath: 'c', paths: ['c', 'd'] }, { firstPath: 'e', paths: ['e', 'f'] }, { firstPath: 'g', paths: ['g', 'h'] }], 3, 1_000)).toEqual({ kind: 'impossible' });
  });

  it('gives the same result for a shuffled input', () => {
    const paths = groupsOf([2, 2, 1, 2, 1, 1]);
    const shuffled = [...paths].reverse().sort((left, right) => (left.length * 7 + left.charCodeAt(5)) - (right.length * 7 + right.charCodeAt(5)));
    const straight = suggestSplits(input([unit('unit1', paths)], [], 3), types.isProxy);
    const mixed = suggestSplits(input([unit('unit1', shuffled)], [], 3), types.isProxy);
    expect(mixed).toEqual(straight);
  });

  it('gives a valid split of sizes 4 and 3 for stem groups of 3, 2, 1, 1 with a limit of 4, the same for every order of the input', () => {
    // Among splits with the same sorted part sizes the first one found in the fixed search order wins; the search
    // does not claim to reach every split of those sizes, but it never depends on the order the paths came in.
    const paths = groupsOf([3, 2, 1, 1]);
    const straight = suggestSplits(input([unit('unit1', paths)], [], 4), types.isProxy);
    expect(straight.ok).toBe(true);
    if (!straight.ok) return;
    const [suggestion] = straight.suggestions;
    expect(suggestion?.parts.map((part) => part.ownedPaths.length).sort((left, right) => right - left)).toEqual([4, 3]);
    expect([...(suggestion?.parts.flatMap((part) => part.ownedPaths) ?? [])].sort()).toEqual([...paths].sort());
    const orders = [
      [...paths].reverse(),
      [...paths].sort((left, right) => left.charCodeAt(5) - right.charCodeAt(5) || right.length - left.length),
      [...paths.slice(4), ...paths.slice(0, 4)],
      [...paths].sort((left, right) => (left.length * 31 + left.charCodeAt(6)) - (right.length * 31 + right.charCodeAt(6))),
    ];
    for (const order of orders) {
      expect(suggestSplits(input([unit('unit1', order)], [], 4), types.isProxy)).toEqual(straight);
    }
  });

  // Stem groups (sizes below) with a limit of 15 that the 20000-step search cannot decide, and a feasible one it
  // finds a split for but cannot finish improving.
  const UNDECIDED_SIZES = [2, 2, 2, 2, 2, 4, 2, 2, 2, 2, 4, 4, 2, 4, 4, 5];
  const LIMITED_SIZES = [2, 2, 3, 3, 2, 2, 2, 4, 3, 4, 3, 5, 3, 5, 2];
  const sizedGroups = (sizes: readonly number[]) =>
    sizes.map((size, index) => {
      const paths = stemGroup(`g${String(index).padStart(2, '0')}`, size);
      return { firstPath: paths[0] as string, paths };
    });

  it('caps the caller step limit at the default and reads an unusable one as the default', () => {
    for (const limit of [Number.POSITIVE_INFINITY, Number.NaN, 0, -1, 1.5, 1e9]) {
      expect(packStemGroups(sizedGroups(UNDECIDED_SIZES), 15, limit)).toEqual({ kind: 'undecided' });
    }
    expect(packStemGroups(sizedGroups(UNDECIDED_SIZES), 15)).toEqual({ kind: 'undecided' });
  });

  it('reports split-undecided through suggestSplits when the search reaches its step limit before any split', () => {
    const result = suggestSplits(input([unit('unit1', groupsOf(UNDECIDED_SIZES))], [], 15), types.isProxy);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.suggestions).toEqual([]);
    expect(result.unsplittable).toEqual([
      { unitId: 'unit1', reasons: ['too-many-owned-files'], unsplittable: 'split-undecided' },
    ]);
    expect(partitionCheck.calls).toBe(0);
  });

  it('passes searchLimitReached on to the suggestion only when the limit was reached after a split was found', () => {
    const limited = suggestSplits(input([unit('unit1', groupsOf(LIMITED_SIZES))], [], 15), types.isProxy);
    expect(limited.ok).toBe(true);
    if (!limited.ok) return;
    expect(limited.unsplittable).toEqual([]);
    expect(limited.suggestions).toHaveLength(1);
    expect(limited.suggestions[0]?.searchLimitReached).toBe(true);
    const ordinary = suggestSplits(input([unit('unit1', groupsOf([2, 2, 1, 2, 1, 1]))], [], 3), types.isProxy);
    expect(ordinary.ok && ordinary.suggestions[0] !== undefined && 'searchLimitReached' in ordinary.suggestions[0]).toBe(false);
  });

  it('refuses a Proxy nested inside a unit without running its traps', () => {
    let trapCalls = 0;
    const nestedPaths = new Proxy(['src/a.ts', 'src/b.ts'], {
      get(target, property, receiver) {
        trapCalls += 1;
        return Reflect.get(target, property, receiver);
      },
    });
    expect(suggestSplits(input([unit('unit1', nestedPaths)]), types.isProxy)).toEqual({ ok: false, reason: 'invalid-input' });
    const nestedUnit = new Proxy(unit('unit2', ['src/a.ts']), {
      get(target, property, receiver) {
        trapCalls += 1;
        return Reflect.get(target, property, receiver);
      },
    });
    expect(suggestSplits(input([nestedUnit]), types.isProxy)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(trapCalls).toBe(0);
  });

  it('refuses malformed and adversarial inputs for split suggestions without throwing or invoking getters', () => {
    const validUnits = [unit('unit1', ['src/one.ts'])];
    const validInput = input(validUnits);
    const invalidValues: unknown[] = [
      null,
      undefined,
      42,
      'not an envelope',
      input('not an array'),
      { units: validUnits, parkCounts: { length: 1 }, limits: {} },
      input({ length: 2 ** 53 - 1, 0: validUnits[0] }),
      input(new Array(1)),
      input([{ ...unit('unit1', ['src/one.ts']), id: 7 }]),
      input(validUnits, [{ unitId: 7, parkCount: 1 }]),
      input(validUnits, [{ unitId: 'unit1', parkCount: '3' }]),
      input(validUnits, [{ unitId: 'unit1', parkCount: -1 }]),
      input(validUnits, [{ unitId: 'unit1', parkCount: 1.5 }]),
      input(validUnits, [{ unitId: 'unknown', parkCount: 1 }]),
      input(validUnits, [], 0),
      input(validUnits, [], 16),
      input(validUnits, [], 1.5),
      input(Array.from({ length: 513 }, (_, index) => unit(`unit${index}`, ['src/one.ts']))),
      input([unit('unit1', Array.from({ length: 257 }, (_, index) => `src/${index}.ts`))]),
      input([unit('unit1', ['src/one.ts'], 'queued', Array.from({ length: 65 }, (_, index) => `dep${index}`))]),
      { ...validInput, ['__proto__']: 'polluted' },
      { ...validInput, constructor: 'polluted' },
      { ...validInput, prototype: 'polluted' },
    ];

    for (const invalid of invalidValues) {
      expect(suggestSplits(invalid, types.isProxy)).toEqual({ ok: false, reason: 'invalid-input' });
    }
    expect(suggestSplits(validInput, undefined as never)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(suggestSplits(validInput, 'not a detector' as never)).toEqual({
      ok: false,
      reason: 'invalid-input',
    });

    let getterCalls = 0;
    const getterInput = { ...validInput };
    Object.defineProperty(getterInput, 'limits', {
      enumerable: true,
      get: () => {
        getterCalls += 1;
        throw new Error('hostile getter');
      },
    });
    expect(suggestSplits(getterInput, types.isProxy)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(getterCalls).toBe(0);

    let proxyCalls = 0;
    const proxied = new Proxy(validInput, {
      get(target, property, receiver) {
        proxyCalls += 1;
        return Reflect.get(target, property, receiver);
      },
      ownKeys(target) {
        proxyCalls += 1;
        return Object.keys(target);
      },
    });
    expect(suggestSplits(proxied, types.isProxy)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(proxyCalls).toBe(0);
  });
});
