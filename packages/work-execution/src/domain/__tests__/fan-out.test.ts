import { describe, expect, it } from 'vitest';

import { types } from 'node:util';

import type { IsProxy } from '@fleet/shared';

import {
  selectFanOutSeats,
  selectFanOutWinner,
  planAutoSplit,
} from '../fan-out.js';

// ---------------------------------------------------------------------------
// Fixtures: valid plain-record inputs used across all helper tests.
// ---------------------------------------------------------------------------

const validSeatPlan = {
  impl_a: { tool: 'opencode', model: 'acme/minimax-m3.1-flash' },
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

/** A trusted, side-effect-free detector that never reports a Proxy. */
const neverProxy = () => false;

/** Casts an untrusted value into the detector position for a refusal test. */
const asDetector = (value: unknown) => value as IsProxy;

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
// The required trusted detector.
//
// An omitted or non-function detector is refused: snapshotting with a no-op
// default would run a Proxy's traps and could accept trap-controlled data.
// ---------------------------------------------------------------------------

describe('fan-out required trusted detector', () => {
  it('refuses an omitted detector across all fan-out helpers', () => {
    expect(selectFanOutSeats(validSeatPlan, asDetector(undefined))).toEqual({ kind: 'invalid-input' });
    expect(selectFanOutWinner(validCandidateList, asDetector(undefined))).toEqual({ kind: 'invalid' });
    expect(planAutoSplit(validSplit, asDetector(undefined))).toEqual({ kind: 'split-invalid' });
  });

  it('refuses a non-function detector across all fan-out helpers', () => {
    for (const bad of [null, 5, 'neverProxy', true]) {
      expect(selectFanOutSeats(validSeatPlan, asDetector(bad))).toEqual({ kind: 'invalid-input' });
      expect(selectFanOutWinner(validCandidateList, asDetector(bad))).toEqual({ kind: 'invalid' });
      expect(planAutoSplit(validSplit, asDetector(bad))).toEqual({ kind: 'split-invalid' });
    }
  });

  it('refuses a Proxy with no detector instead of running its traps', () => {
    const observed: string[] = [];
    const proxy = new Proxy({ ...validSeatPlan }, {
      get(target, key) {
        observed.push(String(key));
        return Reflect.get(target, key);
      },
    });
    expect(selectFanOutSeats(proxy, asDetector(undefined))).toEqual({ kind: 'invalid-input' });
    expect(selectFanOutWinner([proxy], asDetector(undefined))).toEqual({ kind: 'invalid' });
    expect(planAutoSplit(proxy, asDetector(undefined))).toEqual({ kind: 'split-invalid' });
    expect(observed).toEqual([]);
  });

  it('accepts valid input through an explicit never-detecting detector', () => {
    expect(selectFanOutSeats(validSeatPlan, neverProxy)).toEqual({ kind: 'ok', seats: ['impl_a', 'impl_b'] });
    expect(selectFanOutWinner(validCandidateList, neverProxy)).toEqual({ kind: 'ok', winner: 'impl_a' });
    expect(planAutoSplit(validSplit, neverProxy)).toEqual({ kind: 'ok', mergeOrder: ['part_a', 'part_b'] });
  });

  it('selects a different winner when the candidate order changes', () => {
    const reversed = [...validCandidateList].reverse();
    expect(selectFanOutWinner(reversed, neverProxy)).toEqual({ kind: 'ok', winner: 'impl_b' });
  });
});

// ---------------------------------------------------------------------------
// Seat selection: N seats, plan order, pairwise distinct model families.
// ---------------------------------------------------------------------------

describe('fan-out seat selection', () => {
  it('selects the first N seats in plan order when N is given', () => {
    expect(selectFanOutSeats(validSeatPlan, neverProxy, 3)).toEqual({
      kind: 'ok',
      seats: ['impl_a', 'impl_b', 'impl_c'],
    });
    expect(selectFanOutSeats(validSeatPlan, neverProxy, 2)).toEqual({ kind: 'ok', seats: ['impl_a', 'impl_b'] });
  });

  it('skips a seat whose model family an earlier selected seat already has', () => {
    const sameFamily = {
      impl_a: { tool: 'opencode', model: 'acme/minimax-m3.1-flash' },
      impl_b: { tool: 'opencode', model: 'acme/minimax-m3.1-pro' },
      impl_c: { tool: 'opencode', model: 'acme/argon-4' },
    };
    expect(selectFanOutSeats(sameFamily, neverProxy)).toEqual({ kind: 'ok', seats: ['impl_a', 'impl_c'] });
  });

  it('treats a provider prefix and a variant suffix as the same family', () => {
    const variants = {
      impl_a: { tool: 'opencode', model: 'openrouter/minimax-m3.1-flash:free' },
      impl_b: { tool: 'opencode', model: 'minimax-m3.1-pro#high' },
      impl_c: { tool: 'opencode', model: 'acme/argon-4' },
    };
    expect(selectFanOutSeats(variants, neverProxy)).toEqual({ kind: 'ok', seats: ['impl_a', 'impl_c'] });
  });

  it('refuses when fewer than N distinct families are eligible', () => {
    const oneFamily = {
      impl_a: { tool: 'opencode', model: 'acme/minimax-m3.1-flash' },
      impl_b: { tool: 'opencode', model: 'acme/minimax-m3.1-pro' },
    };
    expect(selectFanOutSeats(oneFamily, neverProxy)).toEqual({ kind: 'fan-out-seats-exhausted' });
    expect(selectFanOutSeats(oneFamily, neverProxy, 3)).toEqual({ kind: 'fan-out-seats-exhausted' });
  });

  it('refuses a seat count outside 2 to 3', () => {
    for (const bad of [0, 1, 4, 2.5, Number.NaN]) {
      expect(selectFanOutSeats(validSeatPlan, neverProxy, bad)).toEqual({ kind: 'invalid-input' });
    }
  });

  it('refuses a seat whose model yields an empty family', () => {
    expect(selectFanOutSeats({ impl_a: { tool: 'opencode', model: '4o-mini' }, impl_b: { tool: 'opencode', model: 'acme/argon-4' } }, neverProxy)).toEqual({
      kind: 'invalid-input',
    });
  });
});

// ---------------------------------------------------------------------------
// Field types: every declared field must have its declared primitive type.
// ---------------------------------------------------------------------------

describe('fan-out field types', () => {
  it('refuses seat fields of the wrong primitive type or missing', () => {
    expect(selectFanOutSeats({ impl_a: { tool: 5, model: 'x' } }, neverProxy)).toEqual({ kind: 'invalid-input' });
    expect(selectFanOutSeats({ impl_a: { tool: 'opencode', model: 7 } }, neverProxy)).toEqual({ kind: 'invalid-input' });
    expect(selectFanOutSeats({ impl_a: { tool: 'opencode' } }, neverProxy)).toEqual({ kind: 'invalid-input' });
    expect(selectFanOutSeats({ impl_a: { tool: '', model: 'acme/x' } }, neverProxy)).toEqual({ kind: 'invalid-input' });
  });

  it('refuses a seat entry that is a primitive instead of a seat record', () => {
    expect(selectFanOutSeats({ impl_a: 1 }, neverProxy)).toEqual({ kind: 'invalid-input' });
    expect(selectFanOutSeats({ impl_a: 'opencode' }, neverProxy)).toEqual({ kind: 'invalid-input' });
    expect(planAutoSplit({ ...validSplit, parts: [{ partId: 1, ownedPaths: ['packages/alpha'], landsAfter: [] }, validSplit.parts[1]] }, neverProxy)).toEqual({
      kind: 'split-invalid',
    });
  });

  it('refuses a candidate weight that is not a number', () => {
    expect(selectFanOutWinner([{ id: 'impl_a', weight: '1' }], neverProxy)).toEqual({ kind: 'invalid' });
    expect(selectFanOutWinner([{ id: 'impl_a', weight: true }], neverProxy)).toEqual({ kind: 'invalid' });
    expect(selectFanOutWinner([{ id: 'impl_a', weight: 1 }], neverProxy)).toEqual({ kind: 'ok', winner: 'impl_a' });
  });

  it('refuses a candidate id that is not a non-empty string', () => {
    expect(selectFanOutWinner([{ id: 5 }], neverProxy)).toEqual({ kind: 'invalid' });
    expect(selectFanOutWinner([{ id: '' }], neverProxy)).toEqual({ kind: 'invalid' });
    expect(selectFanOutWinner([{ weight: 1 }], neverProxy)).toEqual({ kind: 'invalid' });
  });

  it('refuses split part fields of the wrong type', () => {
    const withPart = (patch: Record<string, unknown>) => ({
      ...validSplit,
      parts: [{ ...validSplit.parts[0], ...patch }, validSplit.parts[1]],
    });
    expect(planAutoSplit(withPart({ ownedPaths: [5] }), neverProxy)).toEqual({ kind: 'split-invalid' });
    expect(planAutoSplit(withPart({ ownedPaths: 'packages/alpha' }), neverProxy)).toEqual({ kind: 'split-invalid' });
    expect(planAutoSplit(withPart({ landsAfter: 'part_b' }), neverProxy)).toEqual({ kind: 'split-invalid' });
    expect(planAutoSplit(withPart({ partId: '' }), neverProxy)).toEqual({ kind: 'split-invalid' });
    expect(planAutoSplit(withPart({ ownedPaths: ['packages/alpha'] }), neverProxy)).toEqual({ kind: 'ok', mergeOrder: ['part_a', 'part_b'] });
  });

  it('refuses a candidate that is a primitive or an array instead of a record', () => {
    expect(selectFanOutWinner([5], neverProxy)).toEqual({ kind: 'invalid' });
    expect(selectFanOutWinner([['impl_a']], neverProxy)).toEqual({ kind: 'invalid' });
    expect(selectFanOutWinner([null], neverProxy)).toEqual({ kind: 'invalid' });
  });
});

// ---------------------------------------------------------------------------
// Prototype-polluting keys, at any depth including inside arrays.
// ---------------------------------------------------------------------------

describe('fan-out prototype-polluting keys', () => {
  it('refuses a polluting key nested inside an array and accepts the same shape without it', () => {
    expect(selectFanOutWinner([{ id: 'impl_a', extra: [{ constructor: 1 }] }], neverProxy)).toEqual({ kind: 'invalid' });
    expect(selectFanOutWinner([{ id: 'impl_a', extra: [{ id: 'x' }] }], neverProxy)).toEqual({ kind: 'ok', winner: 'impl_a' });
  });

  it('refuses a polluting key inside a split part array and in a seat record', () => {
    expect(
      planAutoSplit({
        ...validSplit,
        parts: [{ ...validSplit.parts[0], extra: [{ prototype: {} }] }, validSplit.parts[1]],
      }, neverProxy),
    ).toEqual({ kind: 'split-invalid' });
    expect(
      selectFanOutSeats({
        impl_a: { tool: 'opencode', model: 'acme/minimax-m3.1-flash', extra: [{ constructor: 1 }] },
      }, neverProxy),
    ).toEqual({ kind: 'invalid-input' });
  });

  it('refuses polluting keys in every helper input', () => {
    expect(selectFanOutSeats(withOwnProtoKey(), neverProxy)).toEqual({ kind: 'invalid-input' });
    expect(planAutoSplit(withOwnProtoKey(), neverProxy)).toEqual({ kind: 'split-invalid' });
    expect(selectFanOutWinner([withOwnProtoKey()], neverProxy)).toEqual({ kind: 'invalid' });
    expect(selectFanOutSeats({ constructor: {} }, neverProxy)).toEqual({ kind: 'invalid-input' });
    expect(selectFanOutSeats({ prototype: {} }, neverProxy)).toEqual({ kind: 'invalid-input' });
    expect(planAutoSplit({ constructor: {} }, neverProxy)).toEqual({ kind: 'split-invalid' });
    expect(selectFanOutSeats({ impl_a: withOwnProtoKey() }, neverProxy)).toEqual({ kind: 'invalid-input' });
  });
});

// ---------------------------------------------------------------------------
// Hostile input: every refusal below is a typed result, never a throw.
// ---------------------------------------------------------------------------

describe('fan-out hostile input', () => {
  it('accepts the valid controls the refusal tests below are measured against', () => {
    expect(selectFanOutSeats(validSeatPlan, neverProxy)).toEqual({ kind: 'ok', seats: ['impl_a', 'impl_b'] });
    expect(selectFanOutWinner(validCandidateList, neverProxy).kind).toBe('ok');
    expect(planAutoSplit(validSplit, neverProxy).kind).toBe('ok');
  });

  it('refuses null and undefined input across all helpers with typed refusals', () => {
    for (const bad of [null, undefined]) {
      expect(selectFanOutSeats(bad, neverProxy)).toEqual({ kind: 'invalid-input' });
      expect(selectFanOutWinner(bad, neverProxy)).toEqual({ kind: 'invalid' });
      expect(planAutoSplit(bad, neverProxy)).toEqual({ kind: 'split-invalid' });
    }
  });

  it('refuses a primitive where a record is declared', () => {
    for (const bad of [5, 'text', true]) {
      expect(selectFanOutSeats(bad, neverProxy)).toEqual({ kind: 'invalid-input' });
      expect(planAutoSplit(bad, neverProxy)).toEqual({ kind: 'split-invalid' });
    }
  });

  it('refuses a non-array where the candidate list is declared', () => {
    for (const bad of [{ id: 'impl_a' }, 5, 'impl_a', true]) {
      expect(selectFanOutWinner(bad, neverProxy)).toEqual({ kind: 'invalid' });
    }
  });

  it('refuses an array where a seat plan record is declared', () => {
    expect(selectFanOutSeats(['impl_a', 'impl_b'], neverProxy)).toEqual({ kind: 'invalid-input' });
    expect(planAutoSplit(['impl_a'], neverProxy)).toEqual({ kind: 'split-invalid' });
  });

  it('refuses an empty candidate list and an empty seat plan', () => {
    expect(selectFanOutWinner([], neverProxy)).toEqual({ kind: 'invalid' });
    expect(selectFanOutSeats({}, neverProxy)).toEqual({ kind: 'invalid-input' });
  });

  it('refuses a sparse candidate array with a hole', () => {
    expect(selectFanOutWinner(sparseCandidates(), neverProxy)).toEqual({ kind: 'invalid' });
  });

  it('refuses a hostile object with a throwing getter', () => {
    expect(selectFanOutSeats(withThrowingGetter(), neverProxy)).toEqual({ kind: 'invalid-input' });
    expect(selectFanOutWinner([withThrowingGetter()], neverProxy)).toEqual({ kind: 'invalid' });
    expect(planAutoSplit(withThrowingGetter(), neverProxy)).toEqual({ kind: 'split-invalid' });
  });

  it('refuses a Proxy when the supplied detector detects it, and reads it when the detector does not', () => {
    const proxy = new Proxy({ ...validSeatPlan }, {});
    const detectsEverything = () => true;
    expect(selectFanOutSeats(proxy, detectsEverything)).toEqual({ kind: 'invalid-input' });
    expect(selectFanOutWinner([proxy], detectsEverything)).toEqual({ kind: 'invalid' });
    expect(planAutoSplit(proxy, detectsEverything)).toEqual({ kind: 'split-invalid' });
    expect(selectFanOutSeats(proxy, neverProxy)).toEqual({ kind: 'ok', seats: ['impl_a', 'impl_b'] });
  });

  it('refuses an array-like record with a lying enormous length where an array is declared', () => {
    const lying = { length: 2 ** 53 - 1, 0: { id: 'impl_a' } };
    expect(selectFanOutWinner(lying, neverProxy)).toEqual({ kind: 'invalid' });
  });

  it('refuses a real array longer than the snapshot bound', () => {
    const huge: unknown[] = [];
    huge.length = 1025;
    expect(selectFanOutWinner(huge, neverProxy)).toEqual({ kind: 'invalid' });
  });

  it('refuses input beyond the plain-data key and item bounds', () => {
    const wide: Record<string, unknown> = {};
    for (let i = 0; i < 129; i += 1) {
      wide[`seat_${i}`] = { tool: 'opencode', model: `acme/family${i}x` };
    }
    expect(selectFanOutSeats(wide, neverProxy)).toEqual({ kind: 'invalid-input' });
    expect(planAutoSplit(wide, neverProxy)).toEqual({ kind: 'split-invalid' });
  });

  // -------------------------------------------------------------------------
  // The optional sameFamily callback: refused when not a non-Proxy function,
  // never invoked before that check, and used in place of the default equality.
  // -------------------------------------------------------------------------

  it('refuses Proxy-wrapped sameFamily function in selectFanOutSeats without invoking trap', () => {
    const observed: string[] = [];
    const hostile = new Proxy(() => false, {
      apply() {
        observed.push('apply');
        throw new Error('boom');
      },
    });
    const result = selectFanOutSeats(validSeatPlan, types.isProxy, 2, hostile);
    expect(result).toEqual({ ok: false, reason: 'invalid-input', detail: 'sameFamily must be a non-Proxy function' });
    expect(observed).toEqual([]);
  });

  it('refuses a revoked function Proxy as sameFamily with a typed refusal instead of throwing', () => {
    const { proxy, revoke } = Proxy.revocable(() => false, {});
    revoke();
    const refusal = { ok: false, reason: 'invalid-input', detail: 'sameFamily must be a non-Proxy function' };
    expect(() => selectFanOutSeats(validSeatPlan, types.isProxy, 2, proxy)).not.toThrow();
    expect(selectFanOutSeats(validSeatPlan, types.isProxy, 2, proxy)).toEqual(refusal);
  });

  it('refuses a null and a non-function sameFamily value with the same typed refusal', () => {
    for (const bad of [null, 5, 'same', { call: () => false }] as unknown[] ) {
      expect(selectFanOutSeats(validSeatPlan, neverProxy, 2, bad as never)).toEqual({
        ok: false,
        reason: 'invalid-input',
        detail: 'sameFamily must be a non-Proxy function',
      });
    }
  });

  it('refuses a sameFamily callback when the detector throws or answers anything but false', () => {
    const refusal = { ok: false, reason: 'invalid-input', detail: 'sameFamily must be a non-Proxy function' };
    let invoked = 0;
    const callback = () => {
      invoked += 1;
      return false;
    };
    const throwingDetector = ((value: unknown) => {
      if (typeof value === 'function') {
        throw new Error('boom');
      }
      return false;
    }) as IsProxy;
    const truthyDetector = ((value: unknown) => (typeof value === 'function' ? 'yes' : false)) as unknown as IsProxy;
    expect(() => selectFanOutSeats(validSeatPlan, throwingDetector, 2, callback)).not.toThrow();
    expect(selectFanOutSeats(validSeatPlan, throwingDetector, 2, callback)).toEqual(refusal);
    expect(selectFanOutSeats(validSeatPlan, truthyDetector, 2, callback)).toEqual(refusal);
    expect(invoked).toBe(0);
  });

  it('returns a typed invalid-input result when the sameFamily callback throws', () => {
    const throwing = () => {
      throw new Error('boom');
    };
    expect(() => selectFanOutSeats(validSeatPlan, neverProxy, 2, throwing)).not.toThrow();
    expect(selectFanOutSeats(validSeatPlan, neverProxy, 2, throwing)).toEqual({ kind: 'invalid-input' });
  });

  it('uses the default family equality when sameFamily is undefined', () => {
    const near = {
      impl_a: { tool: 'opencode', model: 'acme/minimax-m3.1-flash' },
      impl_b: { tool: 'opencode', model: 'acme/minimax-m3.1-pro' },
      impl_c: { tool: 'opencode', model: 'acme/argon-4' },
    };
    expect(selectFanOutSeats(near, neverProxy, 2, undefined)).toEqual({ kind: 'ok', seats: ['impl_a', 'impl_c'] });
  });

  it('selects seats with the caller-supplied sameFamily callback instead of the default', () => {
    const near = {
      impl_a: { tool: 'opencode', model: 'acme/alpha-1' },
      impl_b: { tool: 'opencode', model: 'acme/alpine-2' },
      impl_c: { tool: 'opencode', model: 'acme/argon-4' },
    };
    const alPair = (left: string, right: string) =>
      left === right || (left.startsWith('al') && right.startsWith('al'));
    // The default equality keeps alpha, alpine and argon distinct; a callback
    // that merges the two `al-` families skips impl_b, so the selection changes.
    expect(selectFanOutSeats(near, neverProxy, 2)).toEqual({ kind: 'ok', seats: ['impl_a', 'impl_b'] });
    expect(selectFanOutSeats(near, neverProxy, 2, alPair)).toEqual({ kind: 'ok', seats: ['impl_a', 'impl_c'] });
    const merged = () => true;
    expect(selectFanOutSeats(near, neverProxy, 2, merged)).toEqual({ kind: 'fan-out-seats-exhausted' });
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
