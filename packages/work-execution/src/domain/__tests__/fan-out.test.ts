import { describe, expect, it } from 'vitest';

import {
  selectFanOutSeats,
  selectFanOutWinner,
  planAutoSplit,
} from '../fan-out.js';

// ---------------------------------------------------------------------------
// Fixtures: valid plain-record inputs used across all helper tests.
// ---------------------------------------------------------------------------

const validSeatPlan = {
  impl_a: { tool: 'opencode', model: 'acme/mercury-3' },
  impl_b: { tool: 'opencode', model: 'acme/argon-4' },
  impl_c: { tool: 'opencode', model: 'acme/glm-5.3' },
};

const validCandidateList = [
  { id: 'impl_a', weight: 1 },
  { id: 'impl_b', weight: 2 },
];

const validSplit = {
  parentOwnedPaths: ['packages/alpha', 'packages/beta'],
  parts: [
    { partId: 'part_a', ownedPaths: ['packages/alpha'], landsAfter: [] },
    { partId: 'part_b', ownedPaths: ['packages/beta'], landsAfter: ['part_a'] },
  ],
};

/** An own enumerable `__proto__` key (a literal would set the prototype instead). */
function withOwnProtoKey(): Record<string, unknown> {
  const record: Record<string, unknown> = { marker: true };
  Object.defineProperty(record, '__proto__', {
    value: { injected: true },
    enumerable: true,
    writable: true,
    configurable: true,
  });
  return record;
}

/** An object whose single property is a throwing getter. */
function withThrowingGetter(): Record<string, unknown> {
  const record: Record<string, unknown> = {};
  Object.defineProperty(record, 'hostile', {
    get() {
      throw new Error('boom');
    },
    enumerable: true,
    configurable: true,
  });
  return record;
}

/** A sparse array with a hole at index 1. */
function sparseCandidates(): unknown[] {
  const sparse: unknown[] = [{ id: 'impl_a' }];
  sparse[2] = { id: 'impl_c' };
  return sparse;
}

// ---------------------------------------------------------------------------
// Success and the omitted `isProxy` default.
//
// The assertions below pin exact outputs, so replacing the implementation
// with a constant or an identity function would fail them.
// ---------------------------------------------------------------------------

describe('fan-out accepts omitted isProxy parameter', () => {
  it('accepts omitted isProxy parameter across all fan-out helpers', () => {
    expect(selectFanOutSeats(validSeatPlan)).toEqual({ kind: 'ok', seats: ['impl_a', 'impl_b'] });
    expect(selectFanOutWinner(validCandidateList)).toEqual({ kind: 'ok', winner: 'impl_a' });
    expect(planAutoSplit(validSplit)).toEqual({ kind: 'ok', mergeOrder: ['part_a', 'part_b'] });
  });

  it('selects a different winner when the candidate order changes', () => {
    const reversed = [...validCandidateList].reverse();
    expect(selectFanOutWinner(reversed)).toEqual({ kind: 'ok', winner: 'impl_b' });
  });

  it('accepts an explicit never-detecting detector like an omitted one', () => {
    const neverProxy = () => false;
    expect(selectFanOutSeats(validSeatPlan, neverProxy)).toEqual({ kind: 'ok', seats: ['impl_a', 'impl_b'] });
    expect(selectFanOutWinner(validCandidateList, neverProxy)).toEqual({ kind: 'ok', winner: 'impl_a' });
    expect(planAutoSplit(validSplit, neverProxy)).toEqual({ kind: 'ok', mergeOrder: ['part_a', 'part_b'] });
  });
});

// ---------------------------------------------------------------------------
// Seat selection: N seats, plan order, pairwise distinct model families.
// ---------------------------------------------------------------------------

describe('fan-out seat selection', () => {
  it('selects the first N seats in plan order when N is given', () => {
    expect(selectFanOutSeats(validSeatPlan, undefined, 3)).toEqual({
      kind: 'ok',
      seats: ['impl_a', 'impl_b', 'impl_c'],
    });
    expect(selectFanOutSeats(validSeatPlan, undefined, 2)).toEqual({ kind: 'ok', seats: ['impl_a', 'impl_b'] });
  });

  it('skips a seat whose model family an earlier selected seat already has', () => {
    const sameFamily = {
      impl_a: { tool: 'opencode', model: 'acme/mercury-3' },
      impl_b: { tool: 'opencode', model: 'acme/mercury-4' },
      impl_c: { tool: 'opencode', model: 'acme/argon-4' },
    };
    expect(selectFanOutSeats(sameFamily)).toEqual({ kind: 'ok', seats: ['impl_a', 'impl_c'] });
  });

  it('treats a provider prefix and a variant suffix as the same family', () => {
    const variants = {
      impl_a: { tool: 'opencode', model: 'openrouter/mercury-3:free' },
      impl_b: { tool: 'opencode', model: 'mercury-4#high' },
      impl_c: { tool: 'opencode', model: 'acme/argon-4' },
    };
    expect(selectFanOutSeats(variants)).toEqual({ kind: 'ok', seats: ['impl_a', 'impl_c'] });
  });

  it('refuses when fewer than N distinct families are eligible', () => {
    const oneFamily = {
      impl_a: { tool: 'opencode', model: 'acme/mercury-3' },
      impl_b: { tool: 'opencode', model: 'acme/mercury-4' },
    };
    expect(selectFanOutSeats(oneFamily)).toEqual({ kind: 'fan-out-seats-exhausted' });
    expect(selectFanOutSeats(oneFamily, undefined, 3)).toEqual({ kind: 'fan-out-seats-exhausted' });
  });

  it('refuses a seat count outside 2 to 3', () => {
    for (const bad of [0, 1, 4, 2.5, Number.NaN]) {
      expect(selectFanOutSeats(validSeatPlan, undefined, bad)).toEqual({ kind: 'invalid-input' });
    }
  });

  it('refuses a seat whose model yields an empty family', () => {
    expect(selectFanOutSeats({ impl_a: { tool: 'opencode', model: '4o-mini' }, impl_b: { tool: 'opencode', model: 'acme/argon-4' } })).toEqual({
      kind: 'invalid-input',
    });
  });
});

// ---------------------------------------------------------------------------
// Field types: every declared field must have its declared primitive type.
// ---------------------------------------------------------------------------

describe('fan-out field types', () => {
  it('refuses seat fields of the wrong primitive type or missing', () => {
    expect(selectFanOutSeats({ impl_a: { tool: 5, model: 'x' } })).toEqual({ kind: 'invalid-input' });
    expect(selectFanOutSeats({ impl_a: { tool: 'opencode', model: 7 } })).toEqual({ kind: 'invalid-input' });
    expect(selectFanOutSeats({ impl_a: { tool: 'opencode' } })).toEqual({ kind: 'invalid-input' });
    expect(selectFanOutSeats({ impl_a: { tool: '', model: 'acme/x' } })).toEqual({ kind: 'invalid-input' });
  });

  it('refuses a seat entry that is a primitive instead of a seat record', () => {
    expect(selectFanOutSeats({ impl_a: 1 })).toEqual({ kind: 'invalid-input' });
    expect(selectFanOutSeats({ impl_a: 'opencode' })).toEqual({ kind: 'invalid-input' });
    expect(planAutoSplit({ ...validSplit, parts: [{ partId: 1, ownedPaths: ['packages/alpha'], landsAfter: [] }, validSplit.parts[1]] })).toEqual({
      kind: 'split-invalid',
    });
  });

  it('refuses a candidate weight that is not a number', () => {
    expect(selectFanOutWinner([{ id: 'impl_a', weight: '1' }])).toEqual({ kind: 'invalid' });
    expect(selectFanOutWinner([{ id: 'impl_a', weight: true }])).toEqual({ kind: 'invalid' });
    expect(selectFanOutWinner([{ id: 'impl_a', weight: 1 }])).toEqual({ kind: 'ok', winner: 'impl_a' });
  });

  it('refuses a candidate id that is not a non-empty string', () => {
    expect(selectFanOutWinner([{ id: 5 }])).toEqual({ kind: 'invalid' });
    expect(selectFanOutWinner([{ id: '' }])).toEqual({ kind: 'invalid' });
    expect(selectFanOutWinner([{ weight: 1 }])).toEqual({ kind: 'invalid' });
  });

  it('refuses split part fields of the wrong type', () => {
    const withPart = (patch: Record<string, unknown>) => ({
      ...validSplit,
      parts: [{ ...validSplit.parts[0], ...patch }, validSplit.parts[1]],
    });
    expect(planAutoSplit(withPart({ ownedPaths: [5] }))).toEqual({ kind: 'split-invalid' });
    expect(planAutoSplit(withPart({ ownedPaths: 'packages/alpha' }))).toEqual({ kind: 'split-invalid' });
    expect(planAutoSplit(withPart({ landsAfter: 'part_b' }))).toEqual({ kind: 'split-invalid' });
    expect(planAutoSplit(withPart({ partId: '' }))).toEqual({ kind: 'split-invalid' });
    expect(planAutoSplit(withPart({ ownedPaths: ['packages/alpha'] }))).toEqual({ kind: 'ok', mergeOrder: ['part_a', 'part_b'] });
  });

  it('refuses a candidate that is a primitive or an array instead of a record', () => {
    expect(selectFanOutWinner([5])).toEqual({ kind: 'invalid' });
    expect(selectFanOutWinner([['impl_a']])).toEqual({ kind: 'invalid' });
    expect(selectFanOutWinner([null])).toEqual({ kind: 'invalid' });
  });
});

// ---------------------------------------------------------------------------
// Prototype-polluting keys, at any depth including inside arrays.
// ---------------------------------------------------------------------------

describe('fan-out prototype-polluting keys', () => {
  it('refuses a polluting key nested inside an array and accepts the same shape without it', () => {
    expect(selectFanOutWinner([{ id: 'impl_a', extra: [{ constructor: 1 }] }])).toEqual({ kind: 'invalid' });
    expect(selectFanOutWinner([{ id: 'impl_a', extra: [{ id: 'x' }] }])).toEqual({ kind: 'ok', winner: 'impl_a' });
  });

  it('refuses a polluting key inside a split part array and in a seat record', () => {
    expect(
      planAutoSplit({
        ...validSplit,
        parts: [{ ...validSplit.parts[0], extra: [{ prototype: {} }] }, validSplit.parts[1]],
      }),
    ).toEqual({ kind: 'split-invalid' });
    expect(
      selectFanOutSeats({
        impl_a: { tool: 'opencode', model: 'acme/mercury-3', extra: [{ constructor: 1 }] },
      }),
    ).toEqual({ kind: 'invalid-input' });
  });

  it('refuses polluting keys in every helper input', () => {
    expect(selectFanOutSeats(withOwnProtoKey())).toEqual({ kind: 'invalid-input' });
    expect(planAutoSplit(withOwnProtoKey())).toEqual({ kind: 'split-invalid' });
    expect(selectFanOutWinner([withOwnProtoKey()])).toEqual({ kind: 'invalid' });
    expect(selectFanOutSeats({ constructor: {} })).toEqual({ kind: 'invalid-input' });
    expect(selectFanOutSeats({ prototype: {} })).toEqual({ kind: 'invalid-input' });
    expect(planAutoSplit({ constructor: {} })).toEqual({ kind: 'split-invalid' });
    expect(selectFanOutSeats({ impl_a: withOwnProtoKey() })).toEqual({ kind: 'invalid-input' });
  });
});

// ---------------------------------------------------------------------------
// Hostile input: every refusal below is a typed result, never a throw.
// ---------------------------------------------------------------------------

describe('fan-out hostile input', () => {
  it('accepts the valid controls the refusal tests below are measured against', () => {
    expect(selectFanOutSeats(validSeatPlan).kind).toBe('ok');
    expect(selectFanOutWinner(validCandidateList).kind).toBe('ok');
    expect(planAutoSplit(validSplit).kind).toBe('ok');
  });

  it('refuses null and undefined input across all helpers with typed refusals', () => {
    for (const bad of [null, undefined]) {
      expect(selectFanOutSeats(bad)).toEqual({ kind: 'invalid-input' });
      expect(selectFanOutWinner(bad)).toEqual({ kind: 'invalid' });
      expect(planAutoSplit(bad)).toEqual({ kind: 'split-invalid' });
    }
  });

  it('refuses a primitive where a record is declared', () => {
    for (const bad of [5, 'text', true]) {
      expect(selectFanOutSeats(bad)).toEqual({ kind: 'invalid-input' });
      expect(planAutoSplit(bad)).toEqual({ kind: 'split-invalid' });
    }
  });

  it('refuses a non-array where the candidate list is declared', () => {
    for (const bad of [{ id: 'impl_a' }, 5, 'impl_a', true]) {
      expect(selectFanOutWinner(bad)).toEqual({ kind: 'invalid' });
    }
  });

  it('refuses an array where a seat plan record is declared', () => {
    expect(selectFanOutSeats(['impl_a', 'impl_b'])).toEqual({ kind: 'invalid-input' });
    expect(planAutoSplit(['impl_a'])).toEqual({ kind: 'split-invalid' });
  });

  it('refuses an empty candidate list and an empty seat plan', () => {
    expect(selectFanOutWinner([])).toEqual({ kind: 'invalid' });
    expect(selectFanOutSeats({})).toEqual({ kind: 'invalid-input' });
  });

  it('refuses a sparse candidate array with a hole', () => {
    expect(selectFanOutWinner(sparseCandidates())).toEqual({ kind: 'invalid' });
  });

  it('refuses a hostile object with a throwing getter', () => {
    expect(selectFanOutSeats(withThrowingGetter())).toEqual({ kind: 'invalid-input' });
    expect(selectFanOutWinner([withThrowingGetter()])).toEqual({ kind: 'invalid' });
    expect(planAutoSplit(withThrowingGetter())).toEqual({ kind: 'split-invalid' });
  });

  it('refuses a Proxy when the supplied detector detects it, and reads it when the detector does not', () => {
    const proxy = new Proxy({ ...validSeatPlan }, {});
    const detectsEverything = () => true;
    expect(selectFanOutSeats(proxy, detectsEverything)).toEqual({ kind: 'invalid-input' });
    expect(selectFanOutWinner([proxy], detectsEverything)).toEqual({ kind: 'invalid' });
    expect(planAutoSplit(proxy, detectsEverything)).toEqual({ kind: 'split-invalid' });
    expect(selectFanOutSeats(proxy, () => false)).toEqual({ kind: 'ok', seats: ['impl_a', 'impl_b'] });
  });

  it('refuses an array-like record with a lying enormous length where an array is declared', () => {
    const lying = { length: 2 ** 53 - 1, 0: { id: 'impl_a' } };
    expect(selectFanOutWinner(lying)).toEqual({ kind: 'invalid' });
  });

  it('refuses a real array longer than the snapshot bound', () => {
    const huge: unknown[] = [];
    huge.length = 1025;
    expect(selectFanOutWinner(huge)).toEqual({ kind: 'invalid' });
  });

  it('refuses input beyond the plain-data key and item bounds', () => {
    const wide: Record<string, unknown> = {};
    for (let i = 0; i < 129; i += 1) {
      wide[`seat_${i}`] = { tool: 'opencode', model: `acme/family${i}x` };
    }
    expect(selectFanOutSeats(wide)).toEqual({ kind: 'invalid-input' });
    expect(planAutoSplit(wide)).toEqual({ kind: 'split-invalid' });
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
    expect(planAutoSplit(reversed)).toEqual({ kind: 'ok', mergeOrder: ['part_b', 'part_a'] });
  });

  it('refuses a part count outside 2 to 3', () => {
    const one = { ...validSplit, parts: [validSplit.parts[0]] };
    const four = {
      parentOwnedPaths: ['packages'],
      parts: ['a', 'b', 'c', 'd'].map((id) => ({ partId: id, ownedPaths: [`packages/${id}`], landsAfter: [] })),
    };
    expect(planAutoSplit(one)).toEqual({ kind: 'split-invalid' });
    expect(planAutoSplit(four)).toEqual({ kind: 'split-invalid' });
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
    expect(planAutoSplit(duplicate)).toEqual({ kind: 'split-invalid' });
    expect(planAutoSplit(empty)).toEqual({ kind: 'split-invalid' });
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
    expect(planAutoSplit(outside)).toEqual({ kind: 'split-invalid' });
    expect(planAutoSplit(namePrefix)).toEqual({ kind: 'split-invalid' });
  });

  it('refuses a path with an empty, dot or dot-dot segment', () => {
    for (const bad of ['packages//alpha', 'packages/alpha/../beta', './packages/alpha', 'packages/alpha/']) {
      const split = {
        ...validSplit,
        parts: [{ ...validSplit.parts[0], ownedPaths: [bad] }, validSplit.parts[1]],
      };
      expect(planAutoSplit(split)).toEqual({ kind: 'split-invalid' });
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
    expect(planAutoSplit(equal)).toEqual({ kind: 'split-overlap' });
    expect(planAutoSplit(prefix)).toEqual({ kind: 'split-overlap' });
  });

  it('accepts sibling paths that share a name prefix but not a directory boundary', () => {
    const siblings = {
      parentOwnedPaths: ['packages'],
      parts: [
        { partId: 'part_a', ownedPaths: ['packages/alpha'], landsAfter: [] },
        { partId: 'part_b', ownedPaths: ['packages/alphabet'], landsAfter: [] },
      ],
    };
    expect(planAutoSplit(siblings)).toEqual({ kind: 'ok', mergeOrder: ['part_a', 'part_b'] });
  });

  it('refuses a parent path that no part owns', () => {
    const uncovered = { ...validSplit, parentOwnedPaths: ['packages/alpha', 'packages/beta', 'packages/gamma'] };
    expect(planAutoSplit(uncovered)).toEqual({ kind: 'split-incomplete' });
    expect(planAutoSplit(validSplit)).toEqual({ kind: 'ok', mergeOrder: ['part_a', 'part_b'] });
  });

  it('refuses a landsAfter that names a missing part', () => {
    const missing = {
      ...validSplit,
      parts: [validSplit.parts[0], { ...validSplit.parts[1], landsAfter: ['part_missing'] }],
    };
    expect(planAutoSplit(missing)).toEqual({ kind: 'split-cycle' });
  });

  it('refuses a part that lands after itself', () => {
    const self = {
      ...validSplit,
      parts: [{ ...validSplit.parts[0], landsAfter: ['part_a'] }, validSplit.parts[1]],
    };
    expect(planAutoSplit(self)).toEqual({ kind: 'split-cycle' });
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
    expect(planAutoSplit(two)).toEqual({ kind: 'split-cycle' });
    expect(planAutoSplit(three)).toEqual({ kind: 'split-cycle' });
  });
});
