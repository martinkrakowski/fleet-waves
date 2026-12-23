import { describe, expect, it } from 'vitest';

import type { IsProxy } from '@fleet/shared';

import { planAutoSplit } from '../fan-out.js';

// ---------------------------------------------------------------------------
// Fixtures: valid plain-record inputs used by the tests.
// ---------------------------------------------------------------------------

const validSplit = {
  parentOwnedPaths: ['packages/alpha', 'packages/beta'],
  parts: [
    { partId: 'part_a', ownedPaths: ['packages/alpha'], landsAfter: [] },
    { partId: 'part_b', ownedPaths: ['packages/beta'], landsAfter: ['part_a'] },
  ],
};

/** A trusted, side-effect-free detector that never reports a Proxy. */
const neverProxy = () => false;

/** Casts an untrusted value into the detector position for a refusal test. */
const asDetector = (value: unknown) => value as IsProxy;

// ---------------------------------------------------------------------------
// The required trusted detector.
//
// An omitted or non-function detector is refused: snapshotting with a no-op
// default would run a Proxy's traps and could accept trap-controlled data.
// ---------------------------------------------------------------------------

describe('auto-split required trusted detector', () => {
  it('refuses an omitted detector', () => {
    expect(planAutoSplit(validSplit, asDetector(undefined))).toEqual({ kind: 'split-invalid' });
  });

  it('refuses a non-function detector', () => {
    for (const bad of [null, 5, 'neverProxy', true]) {
      expect(planAutoSplit(validSplit, asDetector(bad))).toEqual({ kind: 'split-invalid' });
    }
  });

  it('refuses a Proxy with no detector instead of running its traps', () => {
    const observed: string[] = [];
    const proxy = new Proxy({ ...validSplit }, {
      get(target, key) {
        observed.push(String(key));
        return Reflect.get(target, key);
      },
    });
    expect(planAutoSplit(proxy, asDetector(undefined))).toEqual({ kind: 'split-invalid' });
    expect(observed).toEqual([]);
  });

  it('accepts valid input through an explicit never-detecting detector', () => {
    expect(planAutoSplit(validSplit, neverProxy)).toEqual({ kind: 'ok', mergeOrder: ['part_a', 'part_b'] });
  });
});

// ---------------------------------------------------------------------------
// Auto-split: parts against the parent, overlap, completeness and dependencies.
// ---------------------------------------------------------------------------

describe('fan-out auto-split plan', () => {
  it('returns the merge order that puts every part after the parts it lands after', () => {
    const reversed = {
      ...validSplit,
      parts: [
        { partId: 'part_a', ownedPaths: ['packages/alpha'], landsAfter: ['part_b'] },
        { partId: 'part_b', ownedPaths: ['packages/beta'], landsAfter: [] },
      ],
    };
    expect(planAutoSplit(reversed, neverProxy)).toEqual({ kind: 'ok', mergeOrder: ['part_b', 'part_a'] });
  });

  it('refuses a part count outside 2 to 3 without an explicit cap', () => {
    const one = { ...validSplit, parts: [validSplit.parts[0]] };
    const four = {
      parentOwnedPaths: ['packages'],
      parts: ['a', 'b', 'c', 'd'].map((id) => ({ partId: id, ownedPaths: [`packages/${id}`], landsAfter: [] })),
    };
    expect(planAutoSplit(one, neverProxy)).toEqual({ kind: 'split-invalid' });
    expect(planAutoSplit(four, neverProxy)).toEqual({ kind: 'split-invalid' });
  });

  it('refuses more parts than the passed maxSubLanes cap allows', () => {
    const three = {
      parentOwnedPaths: ['packages'],
      parts: ['a', 'b', 'c'].map((id) => ({ partId: id, ownedPaths: [`packages/${id}`], landsAfter: [] })),
    };
    expect(planAutoSplit(three, neverProxy, 2)).toEqual({ kind: 'split-invalid' });
    expect(planAutoSplit(three, neverProxy, 3)).toEqual({ kind: 'ok', mergeOrder: ['a', 'b', 'c'] });
    expect(planAutoSplit(three, neverProxy)).toEqual({ kind: 'ok', mergeOrder: ['a', 'b', 'c'] });
  });

  it('refuses a maxSubLanes cap outside 2 to 3', () => {
    for (const bad of [0, 1, 4, 2.5, Number.NaN]) {
      expect(planAutoSplit(validSplit, neverProxy, bad)).toEqual({ kind: 'split-invalid' });
    }
  });

  it('refuses duplicate part ids and a part with no owned paths', () => {
    const duplicate = {
      ...validSplit,
      parts: [validSplit.parts[0], { ...validSplit.parts[1], partId: 'part_a' }],
    };
    const empty = {
      ...validSplit,
      parts: [{ ...validSplit.parts[0], ownedPaths: [] }, validSplit.parts[1]],
    };
    expect(planAutoSplit(duplicate, neverProxy)).toEqual({ kind: 'split-invalid' });
    expect(planAutoSplit(empty, neverProxy)).toEqual({ kind: 'split-invalid' });
  });

  it('accepts a part path contained by a parent path that ends in a glob', () => {
    const glob = {
      parentOwnedPaths: ['packages/app-a/**'],
      parts: [
        { partId: 'part_a', ownedPaths: ['packages/app-a/src'], landsAfter: [] },
        { partId: 'part_b', ownedPaths: ['packages/app-a/tests'], landsAfter: ['part_a'] },
      ],
    };
    expect(planAutoSplit(glob, neverProxy)).toEqual({ kind: 'ok', mergeOrder: ['part_a', 'part_b'] });
  });

  it('accepts a part path contained by a single-star parent glob', () => {
    const glob = {
      parentOwnedPaths: ['packages/app-a/*'],
      parts: [
        { partId: 'part_a', ownedPaths: ['packages/app-a/src'], landsAfter: [] },
        { partId: 'part_b', ownedPaths: ['packages/app-a/tests'], landsAfter: ['part_a'] },
      ],
    };
    expect(planAutoSplit(glob, neverProxy)).toEqual({ kind: 'ok', mergeOrder: ['part_a', 'part_b'] });
  });

  it('refuses a part path outside a glob parent and a bare glob parent that names no tree', () => {
    const outside = {
      parentOwnedPaths: ['packages/app-a/**'],
      parts: [
        { partId: 'part_a', ownedPaths: ['packages/app-b/src'], landsAfter: [] },
        { partId: 'part_b', ownedPaths: ['packages/app-a/tests'], landsAfter: ['part_a'] },
      ],
    };
    expect(planAutoSplit(outside, neverProxy)).toEqual({ kind: 'split-invalid' });
    const bare = {
      parentOwnedPaths: ['*'],
      parts: [
        { partId: 'part_a', ownedPaths: ['packages/app-a'], landsAfter: [] },
        { partId: 'part_b', ownedPaths: ['packages/app-b'], landsAfter: ['part_a'] },
      ],
    };
    expect(planAutoSplit(bare, neverProxy)).toEqual({ kind: 'split-invalid' });
  });

  it('refuses a part path outside every parent path, including a sibling sharing a name prefix', () => {
    const outside = {
      ...validSplit,
      parts: [{ ...validSplit.parts[0], ownedPaths: ['packages/gamma'] }, validSplit.parts[1]],
    };
    const namePrefix = {
      ...validSplit,
      parts: [{ ...validSplit.parts[0], ownedPaths: ['packages/alphabet'] }, validSplit.parts[1]],
    };
    expect(planAutoSplit(outside, neverProxy)).toEqual({ kind: 'split-invalid' });
    expect(planAutoSplit(namePrefix, neverProxy)).toEqual({ kind: 'split-invalid' });
  });

  it('refuses a path with an empty, dot or dot-dot segment', () => {
    for (const bad of ['packages//alpha', 'packages/alpha/../beta', './packages/alpha', 'packages/alpha/']) {
      const split = {
        ...validSplit,
        parts: [{ ...validSplit.parts[0], ownedPaths: [bad] }, validSplit.parts[1]],
      };
      expect(planAutoSplit(split, neverProxy)).toEqual({ kind: 'split-invalid' });
    }
  });

  it('refuses two parts whose owned paths overlap as equal paths or directory prefixes', () => {
    const equal = {
      parentOwnedPaths: ['packages'],
      parts: [
        { partId: 'part_a', ownedPaths: ['packages/alpha'], landsAfter: [] },
        { partId: 'part_b', ownedPaths: ['packages/alpha'], landsAfter: [] },
      ],
    };
    const prefix = {
      parentOwnedPaths: ['packages'],
      parts: [
        { partId: 'part_a', ownedPaths: ['packages/alpha'], landsAfter: [] },
        { partId: 'part_b', ownedPaths: ['packages/alpha/sub'], landsAfter: [] },
      ],
    };
    expect(planAutoSplit(equal, neverProxy)).toEqual({ kind: 'split-overlap' });
    expect(planAutoSplit(prefix, neverProxy)).toEqual({ kind: 'split-overlap' });
  });

  it('accepts sibling paths that share a name prefix but not a directory boundary', () => {
    const siblings = {
      parentOwnedPaths: ['packages'],
      parts: [
        { partId: 'part_a', ownedPaths: ['packages/alpha'], landsAfter: [] },
        { partId: 'part_b', ownedPaths: ['packages/alphabet'], landsAfter: [] },
      ],
    };
    expect(planAutoSplit(siblings, neverProxy)).toEqual({ kind: 'ok', mergeOrder: ['part_a', 'part_b'] });
  });

  it('refuses a parent path that no part owns', () => {
    const uncovered = { ...validSplit, parentOwnedPaths: ['packages/alpha', 'packages/beta', 'packages/gamma'] };
    expect(planAutoSplit(uncovered, neverProxy)).toEqual({ kind: 'split-incomplete' });
    expect(planAutoSplit(validSplit, neverProxy)).toEqual({ kind: 'ok', mergeOrder: ['part_a', 'part_b'] });
  });

  it('refuses a landsAfter that names a missing part', () => {
    const missing = {
      ...validSplit,
      parts: [validSplit.parts[0], { ...validSplit.parts[1], landsAfter: ['part_missing'] }],
    };
    expect(planAutoSplit(missing, neverProxy)).toEqual({ kind: 'split-cycle' });
  });

  it('refuses a part that lands after itself', () => {
    const self = {
      ...validSplit,
      parts: [{ ...validSplit.parts[0], landsAfter: ['part_a'] }, validSplit.parts[1]],
    };
    expect(planAutoSplit(self, neverProxy)).toEqual({ kind: 'split-cycle' });
  });

  it('refuses a dependency cycle between two parts and among three', () => {
    const two = {
      ...validSplit,
      parts: [
        { partId: 'part_a', ownedPaths: ['packages/alpha'], landsAfter: ['part_b'] },
        { partId: 'part_b', ownedPaths: ['packages/beta'], landsAfter: ['part_a'] },
      ],
    };
    const three = {
      parentOwnedPaths: ['packages'],
      parts: [
        { partId: 'part_a', ownedPaths: ['packages/a'], landsAfter: ['part_c'] },
        { partId: 'part_b', ownedPaths: ['packages/b'], landsAfter: ['part_a'] },
        { partId: 'part_c', ownedPaths: ['packages/c'], landsAfter: ['part_b'] },
      ],
    };
    expect(planAutoSplit(two, neverProxy)).toEqual({ kind: 'split-cycle' });
    expect(planAutoSplit(three, neverProxy)).toEqual({ kind: 'split-cycle' });
  });
});

// ---------------------------------------------------------------------------
// Hostile input: every refusal below is a typed result, never a throw.
// ---------------------------------------------------------------------------

describe('auto-split hostile input', () => {
  const invalid = { kind: 'split-invalid' };
  const withPart = (patch: Record<string, unknown>) => ({
    ...validSplit,
    parts: [{ ...validSplit.parts[0], ...patch }, validSplit.parts[1]],
  });
  const withOwnProtoKey = () =>
    Object.defineProperty({ marker: true }, '__proto__', { value: { injected: true }, enumerable: true });

  it('refuses null, primitives, arrays and over-wide records', () => {
    const wide = Object.fromEntries(Array.from({ length: 129 }, (_unused, index) => [`k${index}`, 1]));
    for (const bad of [null, undefined, 5, 'text', true, ['impl_a'], wide]) {
      expect(planAutoSplit(bad, neverProxy)).toEqual(invalid);
    }
  });

  it('refuses split part fields of the wrong type', () => {
    for (const patch of [{ partId: 1 }, { partId: '' }, { ownedPaths: [5] }, { ownedPaths: 'packages/alpha' }, { landsAfter: 'part_b' }]) {
      expect(planAutoSplit(withPart(patch), neverProxy)).toEqual(invalid);
    }
  });

  it('refuses prototype-polluting keys, also inside a part array', () => {
    for (const bad of [withOwnProtoKey(), { constructor: {} }, withPart({ extra: [{ prototype: {} }] })]) {
      expect(planAutoSplit(bad, neverProxy)).toEqual(invalid);
    }
  });

  it('refuses a throwing getter and a detected Proxy', () => {
    const getter = Object.defineProperty({}, 'hostile', {
      enumerable: true,
      get: () => {
        throw new Error('boom');
      },
    });
    expect(planAutoSplit(getter, neverProxy)).toEqual(invalid);
    expect(planAutoSplit(new Proxy({ ...validSplit }, {}), () => true)).toEqual(invalid);
  });
});
