/**
 * FC9D hostile-input and behaviour tests for the pure organisation
 * seat-chain filter: every input is `unknown`, every failure is the typed
 * refusal, and no getter or Proxy `get` trap ever runs.
 */

import { describe, expect, it } from 'vitest';
import * as types from 'node:util/types';

import {
  MAX_KEYED_PROVIDERS,
  MAX_ORG_SEAT_CHAIN_LENGTH,
  MAX_PLAN_QUOTA_SEATS,
  filterSeatChainForOrg,
  type OrgSeatChainEntry,
} from '../org-seat-chain.js';

/** A revoked Proxy throws on every trap, including [[GetPrototypeOf]]. */
function revokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

function entry(seatId: string, provider: string): OrgSeatChainEntry {
  return { seatId, provider };
}

function validInput(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    chain: [entry('seat-a', 'zai'), entry('seat-b', 'openrouter')],
    keyedProviders: ['zai', 'openrouter'],
    planQuotaSeats: [],
    ...overrides,
  };
}

/**
 * Every call must pass a trusted Proxy detector: the filter fails closed
 * without one, so the tests route through this helper with `types.isProxy`
 * unless a test deliberately exercises a hostile detector.
 */
function run(input: unknown, isProxy: (value: unknown) => boolean = types.isProxy) {
  return filterSeatChainForOrg(input, isProxy);
}

/** A Proxy lying about its own `length` data descriptor value. */
function proxyWithLength(target: unknown[], length: number): unknown {
  return new Proxy(target, {
    getOwnPropertyDescriptor(t, prop) {
      const descriptor = Reflect.getOwnPropertyDescriptor(t, prop);
      if (prop === 'length' && descriptor !== undefined) {
        return { ...descriptor, value: length };
      }
      return descriptor;
    },
  });
}

describe('filterSeatChainForOrg', () => {
  it('refuses null, undefined, primitives, arrays, non-plain objects, and Proxies for input with invalid-input', () => {
    for (const bad of [null, undefined, 7, 'x', true, [], [validInput()], () => 1, new Date()]) {
      expect(run(bad, types.isProxy)).toEqual({ ok: false, reason: 'invalid-input' });
    }
    expect(run(new Proxy(validInput(), {}), types.isProxy)).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    expect(run(revokedProxy(), types.isProxy)).toEqual({ ok: false, reason: 'invalid-input' });
  });

  it('refuses missing, extra, symbol, non-enumerable, and prototype-polluting keys on input and chain entries with invalid-input', () => {
    // Missing key on input.
    const missing = validInput();
    delete missing.planQuotaSeats;
    expect(run(missing)).toEqual({ ok: false, reason: 'invalid-input' });
    // Extra key on input.
    expect(run(validInput({ extra: 1 }))).toEqual({ ok: false, reason: 'invalid-input' });
    // Symbol key on input.
    const withSymbol = validInput();
    (withSymbol as Record<symbol, unknown>)[Symbol('s')] = 1;
    expect(run(withSymbol)).toEqual({ ok: false, reason: 'invalid-input' });
    // Non-enumerable key on input.
    const hidden = validInput();
    Object.defineProperty(hidden, 'hidden', { value: 1, enumerable: false });
    expect(run(hidden)).toEqual({ ok: false, reason: 'invalid-input' });
    // Prototype-polluting key on input.
    expect(run(validInput({ __proto__: null, constructor: 1 }))).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    const polluting = validInput();
    Object.defineProperty(polluting, 'constructor', { value: 1, enumerable: true, configurable: true });
    expect(run(polluting)).toEqual({ ok: false, reason: 'invalid-input' });
    // Missing / extra / symbol / prototype-polluting key on a chain entry.
    expect(run(validInput({ chain: [{ seatId: 's' }] }))).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    expect(run(validInput({ chain: [{ seatId: 's', provider: 'zai', extra: 1 }] }))).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    const entrySymbol = { seatId: 's', provider: 'zai' } as Record<symbol, unknown>;
    entrySymbol[Symbol('s')] = 1;
    expect(run(validInput({ chain: [entrySymbol] }))).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    const entryPolluting: Record<string, unknown> = { seatId: 's', provider: 'zai' };
    Object.defineProperty(entryPolluting, '__proto__', { value: 1, enumerable: true, configurable: true });
    expect(run(validInput({ chain: [entryPolluting] }))).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
  });

  it('refuses getters on input, arrays, and chain entries without invoking them', () => {
    // Getter on an input key.
    let inputGetterRan = false;
    const getterInput: Record<string, unknown> = {
      get chain() {
        inputGetterRan = true;
        return [];
      },
      keyedProviders: ['zai'],
      planQuotaSeats: [],
    };
    expect(run(getterInput)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(inputGetterRan).toBe(false);
    // Getter on an array element (keyedProviders).
    let arrayGetterRan = false;
    const getterArray: string[] = ['zai'];
    Object.defineProperty(getterArray, 0, {
      enumerable: true,
      configurable: true,
      get() {
        arrayGetterRan = true;
        return 'zai';
      },
    });
    expect(run(validInput({ keyedProviders: getterArray }))).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    expect(arrayGetterRan).toBe(false);
    // Getter on a chain entry field.
    let entryGetterRan = false;
    const getterEntry = {
      get seatId() {
        entryGetterRan = true;
        return 'seat-a';
      },
      provider: 'zai',
    };
    expect(run(validInput({ chain: [getterEntry] }))).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    expect(entryGetterRan).toBe(false);
  });

  it('refuses non-arrays, array-likes, subclassed arrays, sparse holes, and Proxy arrays with invalid-input', () => {
    for (const badArray of [null, 7, 'x', {}, { length: 1, 0: 'zai' }, () => 1]) {
      expect(run(validInput({ chain: badArray }))).toEqual({
        ok: false,
        reason: 'invalid-input',
      });
      expect(run(validInput({ keyedProviders: badArray }))).toEqual({
        ok: false,
        reason: 'invalid-input',
      });
      expect(run(validInput({ planQuotaSeats: badArray }))).toEqual({
        ok: false,
        reason: 'invalid-input',
      });
    }
    class Sub extends Array {}
    const subclassed = Sub.from(['zai']);
    expect(run(validInput({ keyedProviders: subclassed }))).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    const sparse: string[] = ['zai', 'openrouter'];
    delete sparse[0];
    expect(run(validInput({ keyedProviders: sparse }))).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    // A Proxy array is only refused with a detector; the detector is required.
    expect(run(validInput({ keyedProviders: new Proxy(['zai'], {}) }), types.isProxy)).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    expect(run(validInput({ chain: revokedProxy() as unknown[] }), types.isProxy)).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
  });

  it('refuses over-bound and enormous array lengths in O(1) before ownKeys with invalid-input', () => {
    // Over-bound honest lengths.
    const longChain: unknown[] = [];
    for (let i = 0; i <= MAX_ORG_SEAT_CHAIN_LENGTH; i += 1) {
      longChain.push(entry(`seat-${i}`, 'zai'));
    }
    expect(run(validInput({ chain: longChain }))).toEqual({ ok: false, reason: 'invalid-input' });
    const manyKeyed: string[] = [];
    for (let i = 0; i <= MAX_KEYED_PROVIDERS; i += 1) {
      manyKeyed.push(`p${i}`);
    }
    expect(run(validInput({ keyedProviders: manyKeyed }))).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    const manyQuota: string[] = [];
    for (let i = 0; i <= MAX_PLAN_QUOTA_SEATS; i += 1) {
      manyQuota.push(`s${i}`);
    }
    expect(run(validInput({ planQuotaSeats: manyQuota }))).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    // Enormous length: refused by the O(1) descriptor pre-gate before any key enumeration.
    const enormous = 2 ** 32 - 1;
    expect(run(validInput({ chain: proxyWithLength([], enormous) }))).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    // A length-lying array Proxy whose ownKeys throws and records that it was reached: the
    // refusal must come from the O(1) length pre-gate, so ownKeys is never consulted.
    let ownKeysReached = false;
    const hostileArray = new Proxy(['zai'], {
      getOwnPropertyDescriptor(t, prop) {
        const descriptor = Reflect.getOwnPropertyDescriptor(t, prop);
        if (prop === 'length' && descriptor !== undefined) {
          return { ...descriptor, value: enormous };
        }
        return descriptor;
      },
      ownKeys() {
        ownKeysReached = true;
        throw new Error('ownKeys must never be reached past the O(1) pre-gate');
      },
    });
    expect(run(validInput({ keyedProviders: hostileArray }))).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    expect(ownKeysReached).toBe(false);
  });

  it('refuses non-string and empty seatId, provider, keyedProvider, and planQuotaSeat values with invalid-input', () => {
    for (const bad of ['', 7, null, undefined, true, Symbol('s'), {}, []]) {
      expect(
        run(validInput({ chain: [entry(bad as string, 'zai')] })),
      ).toEqual({ ok: false, reason: 'invalid-input' });
      expect(
        run(validInput({ chain: [entry('seat-a', bad as string)] })),
      ).toEqual({ ok: false, reason: 'invalid-input' });
      expect(run(validInput({ keyedProviders: [bad as string] }))).toEqual({
        ok: false,
        reason: 'invalid-input',
      });
      expect(run(validInput({ planQuotaSeats: [bad as string] }))).toEqual({
        ok: false,
        reason: 'invalid-input',
      });
    }
  });

  it('refuses a duplicate seatId in chain with invalid-input', () => {
    expect(
      run(validInput({ chain: [entry('seat-a', 'zai'), entry('seat-a', 'openrouter')] })),
    ).toEqual({ ok: false, reason: 'invalid-input' });
  });

  it('matches provider and seatId case-sensitively so case differences do not match', () => {
    // Provider case difference: not keyed, so the seat is dropped.
    expect(
      run(validInput({ keyedProviders: ['ZAI'] })),
    ).toEqual({ ok: false, reason: 'no-keyed-seat' });
    // SeatId case difference: not on quota, so the seat is kept.
    expect(
      run(validInput({ planQuotaSeats: ['SEAT-A'] })),
    ).toEqual({ ok: true, chain: [entry('seat-a', 'zai'), entry('seat-b', 'openrouter')] });
    // No trimming or lowercasing ever happens on either side.
    expect(
      run(validInput({ keyedProviders: [' zai'] })),
    ).toEqual({ ok: false, reason: 'no-keyed-seat' });
  });

  it('refuses with no-keyed-seat and never returns the original chain when no usable seat remains', () => {
    // Empty chain.
    expect(run(validInput({ chain: [] }))).toEqual({ ok: false, reason: 'no-keyed-seat' });
    // No keyed providers.
    expect(run(validInput({ keyedProviders: [] }))).toEqual({
      ok: false,
      reason: 'no-keyed-seat',
    });
    // Every keyed seat is on quota.
    expect(run(validInput({ planQuotaSeats: ['seat-a', 'seat-b'] }))).toEqual({
      ok: false,
      reason: 'no-keyed-seat',
    });
    // A refusal never carries the original chain array.
    const originalChain = [entry('seat-a', 'zai')];
    const refusal = run(validInput({ chain: originalChain, keyedProviders: ['unrelated'] }));
    expect(refusal).toEqual({ ok: false, reason: 'no-keyed-seat' });
    expect('chain' in refusal).toBe(false);
  });

  it('preserves input chain order while dropping unkeyed providers and plan-quota seats (even when their provider is keyed)', () => {
    const chain = [
      entry('seat-1', 'zai'),
      entry('seat-2', 'unkeyed'),
      entry('seat-3', 'openrouter'),
      entry('seat-4', 'zai'),
      entry('seat-5', 'openrouter'),
    ];
    const result = run(
      validInput({ chain, keyedProviders: ['zai', 'openrouter'], planQuotaSeats: ['seat-4'] }),
    );
    expect(result).toEqual({
      ok: true,
      chain: [entry('seat-1', 'zai'), entry('seat-3', 'openrouter'), entry('seat-5', 'openrouter')],
    });
  });

  it('returns a fresh chain array of fresh entries so mutating the result does not mutate the input', () => {
    const chain = [entry('seat-a', 'zai'), entry('seat-b', 'openrouter')];
    const result = run(validInput({ chain }));
    if (!result.ok) {
      throw new Error('expected ok');
    }
    expect(result.chain).not.toBe(chain);
    expect(result.chain[0]).not.toBe(chain[0]);
    const mutable = [...result.chain];
    mutable.pop();
    (mutable[0] as { seatId: string }).seatId = 'mutated';
    expect(chain).toEqual([entry('seat-a', 'zai'), entry('seat-b', 'openrouter')]);
  });

  it('refuses input when the isProxy detector throws or is not a function', () => {
    const throwing = () => {
      throw new Error('detector failure');
    };
    expect(run(validInput(), throwing)).toEqual({ ok: false, reason: 'invalid-input' });
    const notAFunction = 42 as unknown as () => boolean;
    expect(run(validInput(), notAFunction)).toEqual({ ok: false, reason: 'invalid-input' });
  });

  it('fails closed when no isProxy detector is passed at all, refusing input a Proxy could have supplied', () => {
    // Bypass the type to prove the runtime refusal, not just the compile error.
    const withoutDetector = filterSeatChainForOrg as (input: unknown) => ReturnType<typeof filterSeatChainForOrg>;
    expect(withoutDetector(validInput())).toEqual({ ok: false, reason: 'invalid-input' });
  });

  it('refuses a revoked or throwing Proxy anywhere in the input with invalid-input instead of throwing', () => {
    // Revoked Proxy as a chain entry.
    expect(
      run(validInput({ chain: [revokedProxy()] }), types.isProxy),
    ).toEqual({ ok: false, reason: 'invalid-input' });
    // Throwing Proxy as the input, caught by the body's catch.
    const throwingInput = new Proxy(validInput(), {
      ownKeys() {
        throw new Error('ownKeys must never escape');
      },
    });
    expect(run(throwingInput, types.isProxy)).toEqual({ ok: false, reason: 'invalid-input' });
  });
});
