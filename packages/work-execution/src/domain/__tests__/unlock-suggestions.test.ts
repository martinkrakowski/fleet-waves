// WUO3: pure, suggest-only unlock proposals for hot-file conflicts. Data, never applied.
import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import { buildUnitInventory } from '../unit-inventory.js';
import { suggestUnlocks } from '../unlock-suggestions.js';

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

function envelope(units: unknown, hotFiles: unknown): Record<string, unknown> {
  return { units, hotFiles };
}

function cloneEnvelope(input: Record<string, unknown>): Record<string, unknown> {
  return {
    units: (input.units as Record<string, unknown>[]).map((value) => ({
      ...value,
      ownedPaths: [...(value.ownedPaths as string[])],
      dependsOn: [...(value.dependsOn as string[])],
      seatHints: [...(value.seatHints as string[])],
    })),
    hotFiles: (input.hotFiles as Record<string, unknown>[]).map((value) => ({ ...value })),
  };
}

describe('unlock suggestions', () => {
  it('proposes removing a barrel from every holder except the lowest id', () => {
    const input = envelope(
      [
        unit('b', { ownedPaths: ['packages/b/src/index.ts', 'packages/b/src/other.ts'] }),
        unit('a', { ownedPaths: ['packages/a/src/', 'packages/b/src/index.ts'] }),
        unit('c', { ownedPaths: ['packages/b/src/index.ts'] }),
      ],
      [{ path: 'packages/b/src/index.ts', kind: 'barrel' }],
    );
    const before = cloneEnvelope(input);

    const result = suggestUnlocks(input, types.isProxy);
    expect(result).toEqual({
      ok: true,
      amendments: [
        {
          unitId: 'b',
          field: 'ownedPaths',
          oldValue: ['packages/b/src/index.ts', 'packages/b/src/other.ts'],
          newValue: ['packages/b/src/other.ts'],
          reason: 'barrel-remove-owned',
        },
        {
          unitId: 'c',
          field: 'ownedPaths',
          oldValue: ['packages/b/src/index.ts'],
          newValue: [],
          reason: 'barrel-remove-owned',
        },
      ],
      batches: [],
    });
    expect(input).toEqual(before);
    if (result.ok) {
      for (const amendment of result.amendments) {
        expect(Object.isFrozen(amendment)).toBe(true);
        expect(Object.isFrozen(amendment.oldValue)).toBe(true);
        expect(Object.isFrozen(amendment.newValue)).toBe(true);
      }
    }
  });

  it('assigns a two-holder hot file to the lowest id and notes the other unit', () => {
    const input = envelope(
      [
        unit('y', { ownedPaths: ['scripts/check-turbo-env.mjs'] }),
        unit('x', { ownedPaths: ['scripts/check-turbo-env.mjs', 'docs/'] }),
      ],
      [{ path: 'scripts/check-turbo-env.mjs', kind: 'file' }],
    );

    const result = suggestUnlocks(input, types.isProxy);
    expect(result).toEqual({
      ok: true,
      amendments: [
        {
          unitId: 'y',
          field: 'ownedPaths',
          oldValue: ['scripts/check-turbo-env.mjs'],
          newValue: [],
          reason: 'assign-hot-file-to-one-unit',
          note: 'lowest-id-keeps-file',
        },
      ],
      batches: [],
    });
  });

  it('proposes one batch unit when three or more units hold the same hot file', () => {
    const input = envelope(
      [
        unit('a', { ownedPaths: ['package.json'] }),
        unit('c', { ownedPaths: ['other/', 'package.json'] }),
        unit('b', { ownedPaths: ['package.json'] }),
        unit('d', { ownedPaths: ['unrelated.ts'] }),
      ],
      [{ path: 'package.json', kind: 'file' }],
    );

    const result = suggestUnlocks(input, types.isProxy);
    expect(result).toEqual({
      ok: true,
      amendments: [],
      batches: [{ hotFile: 'package.json', unitIds: ['a', 'b', 'c'], reason: 'batch-hot-file-unit' }],
    });
  });

  it('ignores merged units and non-hot shared paths', () => {
    const input = envelope(
      [
        unit('a', { ownedPaths: ['packages/shared/src/x.ts', 'packages/shared/src/y.ts'], status: 'merged' }),
        unit('b', { ownedPaths: ['packages/shared/src/x.ts', 'packages/shared/src/y.ts'] }),
      ],
      [{ path: 'packages/shared/src/x.ts', kind: 'file' }],
    );

    const result = suggestUnlocks(input, types.isProxy);
    expect(result).toEqual({ ok: true, amendments: [], batches: [] });

    const noConflict = suggestUnlocks(
      envelope([unit('a', { ownedPaths: ['packages/shared/src/y.ts'] }), unit('b', { ownedPaths: ['packages/shared/src/y.ts'] })], []),
      types.isProxy,
    );
    expect(noConflict).toEqual({ ok: true, amendments: [], batches: [] });
  });

  it('sorts amendments by unitId then path and batches by hotFile deterministically', () => {
    const input = envelope(
      [
        unit('b', { ownedPaths: ['z-barrel.ts', 'a-file.mjs'] }),
        unit('a', { ownedPaths: ['z-barrel.ts', 'a-file.mjs'] }),
        unit('c', { ownedPaths: ['z-barrel.ts'] }),
      ],
      [
        { path: 'z-barrel.ts', kind: 'barrel' },
        { path: 'a-file.mjs', kind: 'file' },
      ],
    );

    const result = suggestUnlocks(input, types.isProxy);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(
      result.amendments.map((value) => [value.unitId, value.oldValue.find((path) => !value.newValue.includes(path))]),
    ).toEqual([
      ['b', 'a-file.mjs'],
      ['b', 'z-barrel.ts'],
      ['c', 'z-barrel.ts'],
    ]);
  });

  it('chains the amendments of a unit holding several hot files so they compose in order', () => {
    const input = envelope(
      [
        unit('b', { ownedPaths: ['z-barrel.ts', 'keep.ts', 'a-file.mjs'] }),
        unit('a', { ownedPaths: ['z-barrel.ts', 'a-file.mjs'] }),
      ],
      [
        { path: 'z-barrel.ts', kind: 'barrel' },
        { path: 'a-file.mjs', kind: 'file' },
      ],
    );

    const result = suggestUnlocks(input, types.isProxy);
    expect(result).toEqual({
      ok: true,
      amendments: [
        {
          unitId: 'b',
          field: 'ownedPaths',
          oldValue: ['z-barrel.ts', 'keep.ts', 'a-file.mjs'],
          newValue: ['z-barrel.ts', 'keep.ts'],
          reason: 'assign-hot-file-to-one-unit',
          note: 'lowest-id-keeps-file',
        },
        {
          unitId: 'b',
          field: 'ownedPaths',
          oldValue: ['z-barrel.ts', 'keep.ts'],
          newValue: ['keep.ts'],
          reason: 'barrel-remove-owned',
        },
      ],
      batches: [],
    });
    if (result.ok) {
      let owned: readonly string[] = ['z-barrel.ts', 'keep.ts', 'a-file.mjs'];
      for (const amendment of result.amendments) {
        expect(amendment.oldValue).toEqual(owned);
        owned = amendment.newValue;
      }
      expect(owned).toEqual(['keep.ts']);
    }
  });

  it('matches hot files against trimmed owned paths exactly', () => {
    const input = envelope(
      [
        unit('a', { ownedPaths: ['packages/a/src/index.ts'] }),
        unit('b', { ownedPaths: ['packages/a/src/index.ts'] }),
      ],
      [{ path: '  packages/a/src/index.ts  ', kind: 'barrel' }],
    );

    const result = suggestUnlocks(input, types.isProxy);
    expect(result).toEqual({
      ok: true,
      amendments: [
        {
          unitId: 'b',
          field: 'ownedPaths',
          oldValue: ['packages/a/src/index.ts'],
          newValue: [],
          reason: 'barrel-remove-owned',
        },
      ],
      batches: [],
    });
  });

  it('refuses malformed and adversarial inputs for unlock suggestions without throwing or invoking getters', () => {
    // null and undefined input.
    expect(suggestUnlocks(null, types.isProxy)).toEqual(INVALID);
    expect(suggestUnlocks(undefined, types.isProxy)).toEqual(INVALID);
    // A non-object envelope and a wrong primitive type.
    expect(suggestUnlocks(42, types.isProxy)).toEqual(INVALID);
    expect(suggestUnlocks('units', types.isProxy)).toEqual(INVALID);
    expect(suggestUnlocks([], types.isProxy)).toEqual(INVALID);
    expect(suggestUnlocks(envelope('nope', []), types.isProxy)).toEqual(INVALID);
    expect(suggestUnlocks(envelope([], 'nope'), types.isProxy)).toEqual(INVALID);
    // A wrong primitive where a string is declared, and the reverse.
    expect(suggestUnlocks(envelope([unit('a', { id: 7 })], []), types.isProxy)).toEqual(INVALID);
    expect(suggestUnlocks(envelope([], [{ path: 7, kind: 'file' }]), types.isProxy)).toEqual(INVALID);
    // Array holes inside array fields.
    const holedUnitsSparse: unknown[] = [];
    holedUnitsSparse[1] = unit('a');
    expect(suggestUnlocks(envelope(holedUnitsSparse, []), types.isProxy)).toEqual(INVALID);
    // A hostile object with a throwing getter, and a Proxy.
    let getterReads = 0;
    const hostile = envelope(
      [
        {
          get id() {
            getterReads += 1;
            throw new Error('getter');
          },
        },
      ],
      [],
    );
    expect(suggestUnlocks(hostile, types.isProxy)).toEqual(INVALID);
    expect(getterReads).toBe(0);
    const proxied = new Proxy(envelope([unit('a'), unit('b')], [{ path: 'x.ts', kind: 'file' }]), {});
    expect(suggestUnlocks(proxied, types.isProxy)).toEqual(INVALID);
    // An array-like object with a lying or enormous length.
    expect(suggestUnlocks(envelope({ length: 5, 0: unit('a') }, []), types.isProxy)).toEqual(INVALID);
    const enormous: unknown[] = [];
    Object.defineProperty(enormous, 'length', { value: 2 ** 32 - 2 });
    expect(suggestUnlocks(envelope(enormous, []), types.isProxy)).toEqual(INVALID);
    // Prototype-polluting keys: an own `__proto__` key on the envelope.
    const polluted: Record<string, unknown> = envelope([unit('a')], []);
    Object.defineProperty(polluted, '__proto__', { value: {}, enumerable: true });
    expect(suggestUnlocks(polluted, types.isProxy)).toEqual(INVALID);
    // Oversized input: more than 512 units, more than 64 hot files, more than 64 dependencies per unit.
    const manyUnits = Array.from({ length: 513 }, (_value, index) => unit(`u${index}`));
    expect(suggestUnlocks(envelope(manyUnits, []), types.isProxy)).toEqual(INVALID);
    const manyHot = Array.from({ length: 65 }, (_value, index) => ({ path: `f${index}.ts`, kind: 'file' }));
    expect(suggestUnlocks(envelope([unit('a')], manyHot), types.isProxy)).toEqual(INVALID);
    expect(
      suggestUnlocks(envelope([unit('a', { dependsOn: Array.from({ length: 65 }, (_v, i) => `d${i}`) })], []), types.isProxy),
    ).toEqual(INVALID);
    // A hotFiles entry missing its path, a bad kind, a dot-segment path, a glob path.
    expect(suggestUnlocks(envelope([unit('a')], [{ kind: 'file' }]), types.isProxy)).toEqual(INVALID);
    expect(suggestUnlocks(envelope([unit('a')], [{ path: 'a.ts', kind: 'symlink' }]), types.isProxy)).toEqual(INVALID);
    expect(suggestUnlocks(envelope([unit('a')], [{ path: './a.ts', kind: 'file' }]), types.isProxy)).toEqual(INVALID);
    expect(suggestUnlocks(envelope([unit('a')], [{ path: 'a/../b.ts', kind: 'file' }]), types.isProxy)).toEqual(INVALID);
    expect(suggestUnlocks(envelope([unit('a')], [{ path: 'a/**/*.ts', kind: 'file' }]), types.isProxy)).toEqual(INVALID);
    // A duplicate unit id, and a duplicate hot file path.
    expect(suggestUnlocks(envelope([unit('a'), unit('a')], []), types.isProxy)).toEqual(INVALID);
    expect(
      suggestUnlocks(envelope([unit('a')], [{ path: 'a.ts', kind: 'file' }, { path: 'a.ts', kind: 'barrel' }]), types.isProxy),
    ).toEqual(INVALID);
    // An oversized path string, and an oversized unit id, both beyond the snapshot string cap.
    expect(suggestUnlocks(envelope([unit('a', { id: 'x'.repeat(257) })], []), types.isProxy)).toEqual(INVALID);
    expect(suggestUnlocks(envelope([unit('a')], [{ path: 'x'.repeat(257), kind: 'file' }]), types.isProxy)).toEqual(INVALID);
    // The one-argument call refuses instead of walking the input.
    expect(suggestUnlocks(envelope([unit('a'), unit('b')], [{ path: 'x.ts', kind: 'file' }]))).toEqual(INVALID);
    // No throw anywhere above; nothing ever echoed.
    expect(Object.keys(INVALID)).toEqual(['ok', 'reason']);
  });

  it('agrees with buildUnitInventory refusals and never reorders the input units', () => {
    const input = envelope([unit('b'), unit('a')], []);
    const before = cloneEnvelope(input);
    const built = buildUnitInventory(input.units, types.isProxy);
    const result = suggestUnlocks(input, types.isProxy);
    expect(result).toEqual({ ok: true, amendments: [], batches: [] });
    expect(input).toEqual(before);
    expect(built.ok).toBe(true);
  });
});
