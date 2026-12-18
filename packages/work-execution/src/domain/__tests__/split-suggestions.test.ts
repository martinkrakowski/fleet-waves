import { types } from 'node:util';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { IsProxy } from '@fleet/shared';

import { planAutoSplit } from '../fan-out.js';
import { suggestSplits } from '../split-suggestions.js';

const { planAutoSplitSpy } = vi.hoisted(() => ({ planAutoSplitSpy: vi.fn() }));

vi.mock('../fan-out.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../fan-out.js')>();
  return {
    ...actual,
    planAutoSplit: (input: unknown, isProxy: IsProxy) => {
      planAutoSplitSpy(input, isProxy);
      return actual.planAutoSplit(input, isProxy);
    },
  };
});

beforeEach(() => {
  planAutoSplitSpy.mockClear();
});

interface TestUnit {
  readonly id: string;
  readonly repository: string;
  readonly ownedPaths: readonly string[];
  readonly dependsOn: readonly string[];
  readonly tier: 0 | 1 | 2;
  readonly venue: 'fleet-v2' | 'fleet-waves' | 'fleet';
  readonly seatHints: readonly string[];
  readonly status: 'queued' | 'briefed' | 'active' | 'parked' | 'merged';
  readonly briefFile: string;
}

function unit(
  id: string,
  ownedPaths: readonly string[],
  overrides: Partial<TestUnit> = {},
): TestUnit {
  return {
    id,
    repository: 'fleet-v2',
    ownedPaths,
    dependsOn: [],
    tier: 1,
    venue: 'fleet-v2',
    seatHints: [],
    status: 'queued',
    briefFile: `${id}.md`,
    ...overrides,
  };
}

function envelope(
  units: readonly TestUnit[],
  parkCounts: readonly { readonly unitId: string; readonly parkCount: number }[] = [],
  maxOwnedFiles = 3,
): Record<string, unknown> {
  return {
    units,
    parkCounts,
    limits: { maxOwnedFiles },
  };
}

function expectInvalid(input: unknown, isProxy: IsProxy = types.isProxy): void {
  expect(suggestSplits(input, isProxy)).toEqual({ ok: false, reason: 'invalid-input' });
}

describe('suggestSplits', () => {
  it('partitions an oversized unit into disjoint parts that cover every owned path exactly once', () => {
    const ownedPaths = [
      'src/delta.ts',
      'src/alpha.ts',
      'src/charlie.ts',
      'src/bravo.ts',
    ];
    const result = suggestSplits(envelope([unit('unit-a', ownedPaths)]), types.isProxy);

    if (!result.ok) {
      throw new Error('expected split suggestions');
    }

    expect(result.suggestions).toEqual([
      {
        unitId: 'unit-a',
        reasons: ['too-many-owned-files'],
        parts: [
          {
            partId: 'unit-aa',
            ownedPaths: ['src/alpha.ts', 'src/bravo.ts', 'src/charlie.ts'],
            landsAfter: [],
          },
          {
            partId: 'unit-ab',
            ownedPaths: ['src/delta.ts'],
            landsAfter: ['unit-aa'],
          },
        ],
        mergeOrder: ['unit-aa', 'unit-ab'],
      },
    ]);
    expect(result.unsplittable).toEqual([]);

    const suggestion = result.suggestions[0] as (typeof result.suggestions)[number];
    const emittedPaths = suggestion.parts.flatMap((part) => part.ownedPaths);
    expect(new Set(emittedPaths).size).toBe(emittedPaths.length);
    expect([...emittedPaths].sort()).toEqual([...ownedPaths].sort());
  });

  it('keeps a test file with its source file when both are owned', () => {
    const result = suggestSplits(
      envelope([unit('unit-a', ['aaa.ts', 'src/example.test.ts', 'src/__tests__/example.ts'])], [], 2),
      types.isProxy,
    );

    if (!result.ok) {
      throw new Error('expected split suggestions');
    }

    const suggestion = result.suggestions[0] as (typeof result.suggestions)[number];
    const pairedPart = suggestion.parts.find((part) => part.ownedPaths.includes('src/__tests__/example.ts'));
    expect(pairedPart?.ownedPaths).toEqual(['src/__tests__/example.ts', 'src/example.test.ts']);
  });

  it('suggests a split for repeated parks even when the unit is small', () => {
    const result = suggestSplits(
      envelope([unit('unit-a', ['src/one.ts', 'src/two.ts'])], [{ unitId: 'unit-a', parkCount: 3 }], 1),
      types.isProxy,
    );

    if (!result.ok) {
      throw new Error('expected split suggestions');
    }

    const suggestion = result.suggestions[0] as (typeof result.suggestions)[number];
    expect(suggestion.reasons).toContain('repeated-parks');
    expect(suggestion.parts).toHaveLength(2);
  });

  it('leaves a unit within the rules unsplit', () => {
    const result = suggestSplits(envelope([unit('unit-a', ['src/one.ts', 'src/two.ts'])]), types.isProxy);

    if (!result.ok) {
      throw new Error('expected split suggestions');
    }

    expect(result.suggestions).toEqual([]);
    expect(result.unsplittable).toEqual([]);
    expect(planAutoSplitSpy).not.toHaveBeenCalled();
  });

  it('reports a unit that cannot be split into two parts without calling the partition check', () => {
    const result = suggestSplits(
      envelope([unit('unit-a', ['src/one.ts'])], [{ unitId: 'unit-a', parkCount: 3 }]),
      types.isProxy,
    );

    if (!result.ok) {
      throw new Error('expected an unsplittable unit');
    }

    expect(result.suggestions).toEqual([]);
    expect(result.unsplittable).toEqual([
      {
        unitId: 'unit-a',
        reasons: ['repeated-parks'],
        unsplittable: 'fewer-than-two-parts',
      },
    ]);
    expect(planAutoSplitSpy).not.toHaveBeenCalled();
  });

  it('refuses a stem group larger than maxOwnedFiles with a named reason', () => {
    const result = suggestSplits(
      envelope([unit('unit-a', ['src/example.ts', 'src/example.test.ts', 'src/example.spec.ts'])], [], 2),
      types.isProxy,
    );

    if (!result.ok) {
      throw new Error('expected an unsplittable unit');
    }

    expect(result.suggestions).toEqual([]);
    expect(result.unsplittable).toEqual([
      {
        unitId: 'unit-a',
        reasons: ['too-many-owned-files'],
        unsplittable: 'stem-group-too-large',
      },
    ]);
    expect(planAutoSplitSpy).not.toHaveBeenCalled();
  });

  it('emits parts that FANOUT\'s partition check accepts', () => {
    const result = suggestSplits(
      envelope([unit('unit-a', ['src/one.ts', 'src/two.ts', 'src/three.ts', 'src/four.ts'])]),
      types.isProxy,
    );

    if (!result.ok) {
      throw new Error('expected split suggestions');
    }

    const suggestion = result.suggestions[0] as (typeof result.suggestions)[number];
    const checked = planAutoSplit(
      {
        parentOwnedPaths: ['src/one.ts', 'src/two.ts', 'src/three.ts', 'src/four.ts'],
        parts: suggestion.parts,
      },
      types.isProxy,
    );
    expect(checked.kind).toBe('ok');
    if (checked.kind !== 'ok') {
      throw new Error('expected the partition check to accept the suggestion');
    }
    expect(checked.mergeOrder).toEqual(suggestion.mergeOrder);
  });

  it('refuses malformed and adversarial inputs for split suggestions without throwing or invoking getters', () => {
    const validUnit = unit('unit-a', ['src/one.ts']);

    expectInvalid(null);
    expectInvalid(undefined);
    expectInvalid(42);
    expectInvalid('not an envelope');
    expectInvalid({ units: 42, parkCounts: [], limits: { maxOwnedFiles: 3 } });

    const sparseUnits: unknown[] = [];
    sparseUnits[1] = validUnit;
    expectInvalid({ units: sparseUnits, parkCounts: [], limits: { maxOwnedFiles: 3 } });

    expectInvalid({
      units: [validUnit],
      parkCounts: [{ unitId: 'unit-a', parkCount: 'three' }],
      limits: { maxOwnedFiles: 3 },
    });
    expectInvalid({
      units: [validUnit],
      parkCounts: [{ unitId: 42, parkCount: 1 }],
      limits: { maxOwnedFiles: 3 },
    });

    let getterCalls = 0;
    const hostileEnvelope: Record<string, unknown> = {
      units: [validUnit],
      parkCounts: [],
      limits: { maxOwnedFiles: 3 },
    };
    Object.defineProperty(hostileEnvelope, 'units', {
      enumerable: true,
      get: () => {
        getterCalls += 1;
        throw new Error('getter must not run');
      },
    });
    expectInvalid(hostileEnvelope);
    expect(getterCalls).toBe(0);

    expectInvalid(new Proxy(envelope([validUnit]), {}));
    expectInvalid({
      ...envelope([validUnit]),
      units: { 0: validUnit, length: 2 ** 40 },
    });

    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const polluted = envelope([validUnit]);
      Object.defineProperty(polluted, key, {
        value: 'polluted',
        enumerable: true,
        configurable: true,
        writable: true,
      });
      expectInvalid(polluted);
    }

    const tooManyUnits = Array.from({ length: 513 }, (_, index) => unit(`unit-${index}`, ['src/one.ts']));
    expectInvalid(envelope(tooManyUnits));
    expectInvalid(envelope([unit('unit-a', Array.from({ length: 257 }, (_, index) => `src/${index}.ts`))]));
    expectInvalid(
      envelope([
        unit('unit-a', ['src/one.ts'], {
          dependsOn: Array.from({ length: 65 }, (_, index) => `dependency-${index}`),
        }),
      ]),
    );

    for (const maxOwnedFiles of [0, 16, 1.5, '3', null]) {
      expectInvalid(envelope([validUnit], [], maxOwnedFiles as number));
    }
    expectInvalid(envelope([validUnit], [{ unitId: 'unit-a', parkCount: -1 }]));
    expectInvalid(envelope([validUnit], [{ unitId: 'unit-a', parkCount: 1.5 }]));
    expectInvalid(envelope([validUnit], [{ unitId: 'unknown-unit', parkCount: 1 }]));

    expect(suggestSplits(envelope([validUnit]), undefined as unknown as IsProxy)).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    expectInvalid(envelope([validUnit]), 'not a detector' as unknown as IsProxy);
  });
});
