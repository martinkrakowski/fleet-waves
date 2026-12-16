import { describe, expect, it } from 'vitest';

import {
  selectFanOutSeats,
  selectFanOutWinner,
  planAutoSplit,
} from '../fan-out.js';

// ---------------------------------------------------------------------------
// Fixture: valid plain-record inputs used across all helper tests.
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

// ---------------------------------------------------------------------------
// Type-narrowing helpers.
// ---------------------------------------------------------------------------

type SeatsOk = { kind: 'ok'; seats: readonly string[] };
type SeatsAny = { kind: 'invalid-input' } | SeatsOk;
type WinnerOk = { kind: 'ok'; winner: string };
type WinnerAny = { kind: 'invalid'; winner?: string } | WinnerOk;
type SplitOk = { kind: 'ok'; plan: readonly { part: readonly string[]; seat: string }[] };
type SplitAny = { kind: 'split-invalid'; plan?: readonly { part: readonly string[]; seat: string }[] } | SplitOk;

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
    const seatsResult = selectFanOutSeats(validSeatPlan) as SeatsOk & SeatsAny;
    expect(seatsResult.kind).toBe('ok');
    expect(seatsResult.seats).toEqual(['impl_a', 'impl_b', 'impl_c']);

    const winnerResult = selectFanOutWinner(validCandidateList) as WinnerOk & WinnerAny;
    expect(winnerResult.kind).toBe('ok');
    expect(winnerResult.winner).toBe('impl_a');

    const splitResult = planAutoSplit(validSeatPlan) as SplitOk & SplitAny;
    expect(splitResult.kind).toBe('ok');
    expect(splitResult.plan).toEqual([{ part: ['impl_a', 'impl_b', 'impl_c'], seat: 'impl_a' }]);
  });

  it('selects a different winner when the candidate order changes', () => {
    const reversed = [...validCandidateList].reverse();
    const result = selectFanOutWinner(reversed) as WinnerOk & WinnerAny;
    expect(result.kind).toBe('ok');
    expect(result.winner).toBe('impl_b');
  });

  it('accepts an explicit never-detecting detector like an omitted one', () => {
    const neverProxy = () => false;
    expect((selectFanOutSeats(validSeatPlan, neverProxy) as SeatsOk).kind).toBe('ok');
    expect((selectFanOutWinner(validCandidateList, neverProxy) as WinnerOk).kind).toBe('ok');
    expect((planAutoSplit(validSeatPlan, neverProxy) as SplitOk).kind).toBe('ok');
  });
});

// ---------------------------------------------------------------------------
// Hostile input: every refusal below is a typed result, never a throw.
// ---------------------------------------------------------------------------

describe('fan-out hostile input', () => {
  it('refuses null and undefined input across all helpers with typed refusals', () => {
    for (const bad of [null, undefined]) {
      expect((selectFanOutSeats(bad) as SeatsAny).kind).toBe('invalid-input');
      expect((selectFanOutWinner(bad) as WinnerAny).kind).toBe('invalid');
      expect((planAutoSplit(bad) as SplitAny).kind).toBe('split-invalid');
    }
  });

  it('refuses a primitive where a record is declared', () => {
    for (const bad of [5, 'text', true]) {
      expect((selectFanOutSeats(bad) as SeatsAny).kind).toBe('invalid-input');
      expect((planAutoSplit(bad) as SplitAny).kind).toBe('split-invalid');
    }
  });

  it('refuses a non-array where the candidate list is declared', () => {
    for (const bad of [{ id: 'impl_a' }, 5, 'impl_a', true]) {
      expect((selectFanOutWinner(bad) as WinnerAny).kind).toBe('invalid');
    }
  });

  it('refuses an array where a seat plan record is declared', () => {
    expect((selectFanOutSeats(['impl_a', 'impl_b']) as SeatsAny).kind).toBe('invalid-input');
    expect((planAutoSplit(['impl_a']) as SplitAny).kind).toBe('split-invalid');
  });

  it('refuses an empty candidate list', () => {
    expect((selectFanOutWinner([]) as WinnerAny).kind).toBe('invalid');
  });

  it('refuses an empty split record', () => {
    expect((planAutoSplit({}) as SplitAny).kind).toBe('split-invalid');
  });

  it('refuses a sparse candidate array with a hole', () => {
    expect((selectFanOutWinner(sparseCandidates()) as WinnerAny).kind).toBe('invalid');
  });

  it('refuses a wrong primitive field type in candidates and seat entries', () => {
    // A candidate id that is a number instead of a non-empty string.
    expect((selectFanOutWinner([{ id: 5 }]) as WinnerAny).kind).toBe('invalid');
    expect((selectFanOutWinner([{ id: '' }]) as WinnerAny).kind).toBe('invalid');
    expect((selectFanOutWinner([{ weight: 1 }]) as WinnerAny).kind).toBe('invalid');
    // A seat entry that is a primitive instead of a seat-config record.
    expect((selectFanOutSeats({ impl_a: 1 }) as SeatsAny).kind).toBe('invalid-input');
    expect((selectFanOutSeats({ impl_a: 'opencode' }) as SeatsAny).kind).toBe('invalid-input');
    expect((planAutoSplit({ part_a: 1 }) as SplitAny).kind).toBe('split-invalid');
  });

  it('refuses a candidate that is a primitive or an array instead of a record', () => {
    expect((selectFanOutWinner([5]) as WinnerAny).kind).toBe('invalid');
    expect((selectFanOutWinner([['impl_a']]) as WinnerAny).kind).toBe('invalid');
    expect((selectFanOutWinner([null]) as WinnerAny).kind).toBe('invalid');
  });

  it('refuses a hostile object with a throwing getter', () => {
    expect((selectFanOutSeats(withThrowingGetter()) as SeatsAny).kind).toBe('invalid-input');
    expect((selectFanOutWinner([withThrowingGetter()]) as WinnerAny).kind).toBe('invalid');
    expect((planAutoSplit(withThrowingGetter()) as SplitAny).kind).toBe('split-invalid');
  });

  it('refuses a Proxy when the supplied detector detects it', () => {
    const target = { ...validSeatPlan };
    const proxy = new Proxy(target, {});
    const detectsEverything = () => true;
    expect((selectFanOutSeats(proxy, detectsEverything) as SeatsAny).kind).toBe('invalid-input');
    expect((selectFanOutWinner([proxy], detectsEverything) as WinnerAny).kind).toBe('invalid');
    expect((planAutoSplit(proxy, detectsEverything) as SplitAny).kind).toBe('split-invalid');
  });

  it('refuses an array-like record with a lying enormous length where an array is declared', () => {
    const lying = { length: 2 ** 53 - 1, 0: { id: 'impl_a' } };
    expect((selectFanOutWinner(lying) as WinnerAny).kind).toBe('invalid');
  });

  it('refuses a real array longer than the snapshot bound', () => {
    const huge: unknown[] = [];
    huge.length = 1025;
    expect((selectFanOutWinner(huge) as WinnerAny).kind).toBe('invalid');
  });

  it('refuses prototype-polluting keys in every helper input', () => {
    // Own `__proto__` key on the top-level input.
    expect((selectFanOutSeats(withOwnProtoKey()) as SeatsAny).kind).toBe('invalid-input');
    expect((planAutoSplit(withOwnProtoKey()) as SplitAny).kind).toBe('split-invalid');
    expect((selectFanOutWinner([withOwnProtoKey()]) as WinnerAny).kind).toBe('invalid');
    // Own `constructor` and `prototype` keys on the top-level input.
    expect((selectFanOutSeats({ constructor: {} }) as SeatsAny).kind).toBe('invalid-input');
    expect((selectFanOutSeats({ prototype: {} }) as SeatsAny).kind).toBe('invalid-input');
    expect((planAutoSplit({ constructor: {} }) as SplitAny).kind).toBe('split-invalid');
    // Polluting keys one level down, where Object.keys would otherwise read them.
    expect((selectFanOutSeats({ impl_a: withOwnProtoKey() }) as SeatsAny).kind).toBe('invalid-input');
    expect((selectFanOutWinner([{ id: 'impl_a', extra: { constructor: 1 } }]) as WinnerAny).kind).toBe('invalid');
  });

  it('refuses input beyond the plain-data key and item bounds', () => {
    const wide: Record<string, unknown> = {};
    for (let i = 0; i < 129; i += 1) {
      wide[`seat_${i}`] = { tool: 'opencode' };
    }
    expect((selectFanOutSeats(wide) as SeatsAny).kind).toBe('invalid-input');
    expect((planAutoSplit(wide) as SplitAny).kind).toBe('split-invalid');
  });
});
