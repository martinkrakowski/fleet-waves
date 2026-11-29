// BaseBranchCiCache and classifyBaseCi (AB-TP6A2): the pure classifier maps a
// screened ReadBaseBranchCiStateResult onto a hold/notice decision, and the
// bounded cache refuses every hostile or cross-check-failing write.

import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import {
  BaseBranchCiCache,
  MAX_CACHE_IDENTIFIER_LENGTH,
  classifyBaseCi,
  type BaseCiClassification,
} from '../base-branch-ci.js';

const HEAD = 'a'.repeat(40);
const OTHER_HEAD = 'b'.repeat(40);

function found(
  state: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return { outcome: 'found', baseBranch: 'main', headSha: HEAD, state, ...overrides };
}

function expectUnknown(classification: BaseCiClassification): void {
  expect(classification).toEqual({
    state: 'unknown',
    holdDispatch: false,
    notice: true,
    headSha: null,
  });
}

describe('classifyBaseCi', () => {
  it('classifies a found red result as holdDispatch true with the head SHA', () => {
    expect(classifyBaseCi(found('red'), types.isProxy, 'main')).toEqual({
      state: 'red',
      holdDispatch: true,
      notice: false,
      headSha: HEAD,
    });
  });

  it('classifies found green and pending results as non-holding with the head SHA', () => {
    expect(classifyBaseCi(found('green'), types.isProxy, 'main')).toEqual({
      state: 'green',
      holdDispatch: false,
      notice: false,
      headSha: HEAD,
    });
    expect(classifyBaseCi(found('pending', { baseBranch: 'chain/one-two' }), types.isProxy, 'chain/one-two')).toEqual({
      state: 'pending',
      holdDispatch: false,
      notice: false,
      headSha: HEAD,
    });
  });

  it('returns unknown with notice for undefined, not-found, unavailable, and unknown states', () => {
    expect(classifyBaseCi(undefined, types.isProxy, 'main')).toEqual({
      state: 'unknown',
      holdDispatch: false,
      notice: true,
      headSha: null,
    });
    expectUnknown(classifyBaseCi({ outcome: 'not-found' }, types.isProxy, 'main'));
    expectUnknown(classifyBaseCi({ outcome: 'unavailable', reason: 'ci-failed' }, types.isProxy, 'main'));
    expectUnknown(classifyBaseCi(found('detected'), types.isProxy, 'main'));
  });

  it('returns unknown with notice when the found result has a missing, malformed, or mismatched baseBranch', () => {
    expectUnknown(classifyBaseCi({ outcome: 'found', headSha: HEAD, state: 'red' }, types.isProxy, 'main'));
    expectUnknown(classifyBaseCi(found('red', { baseBranch: 'release/x' }), types.isProxy, 'main'));
    expectUnknown(classifyBaseCi(found('red', { baseBranch: 'MAIN' }), types.isProxy, 'main'));
    // A valid chain branch that differs from the expected branch is a mismatch.
    expectUnknown(classifyBaseCi(found('red', { baseBranch: 'chain/other' }), types.isProxy, 'main'));
    expectUnknown(classifyBaseCi(found('red', { baseBranch: 'main' }), types.isProxy, 'chain/other'));
    // A mismatched branch must come out differently from a matching one.
    expect(classifyBaseCi(found('red', { baseBranch: 'chain/other' }), types.isProxy, 'chain/other')).toEqual({
      state: 'red',
      holdDispatch: true,
      notice: false,
      headSha: HEAD,
    });
  });

  it('returns unknown with notice when the requested baseBranch is invalid', () => {
    expectUnknown(classifyBaseCi(found('red'), types.isProxy, 'release/not-a-chain'));
    expectUnknown(classifyBaseCi(found('red'), types.isProxy, ''));
    expectUnknown(classifyBaseCi(found('red'), types.isProxy, 42 as unknown as string));
  });

  it('returns unknown with notice for an invalid headSha', () => {
    expectUnknown(classifyBaseCi(found('red', { headSha: 'A'.repeat(40) }), types.isProxy, 'main'));
    expectUnknown(classifyBaseCi(found('red', { headSha: 'abc' }), types.isProxy, 'main'));
    expectUnknown(classifyBaseCi(found('red', { headSha: null }), types.isProxy, 'main'));
    expect(classifyBaseCi(found('red', { headSha: OTHER_HEAD }), types.isProxy, 'main')).toEqual({
      state: 'red',
      holdDispatch: true,
      notice: false,
      headSha: OTHER_HEAD,
    });
  });

  it('returns unknown with notice for reserved own keys and extra keys on the result', () => {
    const reserved: Record<string, unknown> = { outcome: 'found', baseBranch: 'main', headSha: HEAD, state: 'red' };
    Object.defineProperty(reserved, '__proto__', {
      value: 'x',
      writable: true,
      enumerable: true,
      configurable: true,
    });
    expectUnknown(classifyBaseCi(reserved, types.isProxy, 'main'));
    expectUnknown(classifyBaseCi(found('red', { extra: 1 }), types.isProxy, 'main'));
    expectUnknown(classifyBaseCi({ ...found('red'), constructor: 'x' }, types.isProxy, 'main'));
    expectUnknown(classifyBaseCi({ ...found('red'), prototype: 'x' }, types.isProxy, 'main'));
  });

  it('rejects null, wrong primitives, non-iterable, sparse array, array-like, and enormous length', () => {
    expectUnknown(classifyBaseCi(null, types.isProxy, 'main'));
    expectUnknown(classifyBaseCi(42, types.isProxy, 'main'));
    expectUnknown(classifyBaseCi('red', types.isProxy, 'main'));
    expectUnknown(classifyBaseCi(true, types.isProxy, 'main'));
    // A non-iterable array-like is not an array and fails the exact-key read.
    expectUnknown(classifyBaseCi({ length: 2, 0: 'a', 1: 'b' }, types.isProxy, 'main'));
    const sparse: unknown[] = [];
    sparse[10] = 'x';
    expectUnknown(classifyBaseCi(sparse, types.isProxy, 'main'));
    const enormous: string[] = [];
    enormous.length = 1_000_000_000;
    expectUnknown(classifyBaseCi(enormous, types.isProxy, 'main'));
  });

  it('rejects own and inherited getters without invoking them', () => {
    let ran = false;
    const ownGetter: Record<string, unknown> = {};
    Object.defineProperty(ownGetter, 'state', {
      enumerable: true,
      get() {
        ran = true;
        return 'red';
      },
    });
    ownGetter.outcome = 'found';
    ownGetter.baseBranch = 'main';
    ownGetter.headSha = HEAD;
    expectUnknown(classifyBaseCi(ownGetter, types.isProxy, 'main'));
    expect(ran).toBe(false);
    const inherited = Object.create(
      {
        get state() {
          ran = true;
          return 'red';
        },
      },
      {
        outcome: { value: 'found', enumerable: true, writable: true },
        baseBranch: { value: 'main', enumerable: true, writable: true },
        headSha: { value: HEAD, enumerable: true, writable: true },
      },
    );
    expectUnknown(classifyBaseCi(inherited, types.isProxy, 'main'));
    expect(ran).toBe(false);
    const throwing: Record<string, unknown> = { ...found('red') };
    Object.defineProperty(throwing, 'state', {
      enumerable: true,
      get(): string {
        throw new Error('must not be read');
      },
    });
    expectUnknown(classifyBaseCi(throwing, types.isProxy, 'main'));
  });

  it('rejects Proxy and revoked Proxy without invoking traps', () => {
    const target = found('red') as Record<string, unknown>;
    const proxy = new Proxy(target, {
      get() {
        throw new Error('trap must not run');
      },
    });
    expectUnknown(classifyBaseCi(proxy, types.isProxy, 'main'));
    const { proxy: revoked, revoke } = Proxy.revocable(found('red'), {});
    revoke();
    expectUnknown(classifyBaseCi(revoked, types.isProxy, 'main'));
  });

  it('rejects Symbol.iterator overrides on objects and arrays', () => {
    const withIterator: Record<string, unknown> = { ...found('red') };
    Object.defineProperty(withIterator, Symbol.iterator, {
      value: function* () {
        yield 1;
      },
      enumerable: false,
      configurable: true,
    });
    expectUnknown(classifyBaseCi(withIterator, types.isProxy, 'main'));
    const arrayIterator: unknown = ['red'];
    Object.defineProperty(arrayIterator, Symbol.iterator, {
      value: () => 1,
      enumerable: false,
      configurable: true,
    });
    expectUnknown(classifyBaseCi(arrayIterator, types.isProxy, 'main'));
  });

  it('rejects a hostile detector and a non-function detector as unknown', () => {
    const throwing = () => {
      throw new Error('detector threw');
    };
    expectUnknown(classifyBaseCi(found('red'), throwing, 'main'));
    expectUnknown(classifyBaseCi(found('red'), (() => true) as typeof types.isProxy, 'main'));
  });
});

describe('BaseBranchCiCache', () => {
  const RED: BaseCiClassification = { state: 'red', holdDispatch: true, notice: false, headSha: HEAD };
  const GREEN: BaseCiClassification = { state: 'green', holdDispatch: false, notice: false, headSha: HEAD };
  const PENDING: BaseCiClassification = { state: 'pending', holdDispatch: false, notice: false, headSha: HEAD };
  const UNKNOWN: BaseCiClassification = { state: 'unknown', holdDispatch: false, notice: true, headSha: null };

  it('stores and returns a classification within the TTL, then expires it', () => {
    const cache = new BaseBranchCiCache(types.isProxy, { ttlMs: 100 });
    cache.set('owner', 'repo', 'main', RED, 1000);
    expect(cache.get('owner', 'repo', 'main', 1099)).toEqual(RED);
    expect(cache.get('owner', 'repo', 'main', 1100)).toBeUndefined();
  });

  it('keeps entries distinct per repository and base branch', () => {
    const cache = new BaseBranchCiCache(types.isProxy);
    cache.set('owner', 'repo', 'main', RED, 1000);
    cache.set('owner', 'repo', 'chain/one', GREEN, 1000);
    cache.set('other', 'repo', 'main', PENDING, 1000);
    expect(cache.get('owner', 'repo', 'main', 1000)).toEqual(RED);
    expect(cache.get('owner', 'repo', 'chain/one', 1000)).toEqual(GREEN);
    expect(cache.get('other', 'repo', 'main', 1000)).toEqual(PENDING);
    expect(cache.get('owner', 'repo', 'chain/two', 1000)).toBeUndefined();
  });

  it('refuses classification when state and holdDispatch disagree', () => {
    const cache = new BaseBranchCiCache(types.isProxy);
    cache.set('owner', 'repo', 'main', { ...RED, holdDispatch: false }, 1000);
    cache.set('owner', 'repo', 'main', { ...GREEN, holdDispatch: true }, 1000);
    cache.set('owner', 'repo', 'main', { ...UNKNOWN, notice: false, headSha: HEAD }, 1000);
    cache.set('owner', 'repo', 'main', { ...PENDING, notice: true }, 1000);
    cache.set('owner', 'repo', 'main', { ...RED, headSha: 'not-a-sha' }, 1000);
    cache.set('owner', 'repo', 'main', { ...UNKNOWN, headSha: HEAD }, 1000);
    expect(cache.get('owner', 'repo', 'main', 1000)).toBeUndefined();
  });

  it('refuses invalid keys, over-long identifiers, non-positive timestamps, expired TTL, and backwards clocks', () => {
    const cache = new BaseBranchCiCache(types.isProxy);
    cache.set('', 'repo', 'main', RED, 1000);
    cache.set('owner', '', 'main', RED, 1000);
    cache.set('owner', 'repo', 'release/not-a-chain', RED, 1000);
    cache.set('a'.repeat(MAX_CACHE_IDENTIFIER_LENGTH + 1), 'repo', 'main', RED, 1000);
    cache.set('owner', 'r'.repeat(MAX_CACHE_IDENTIFIER_LENGTH + 1), 'main', RED, 1000);
    cache.set('bad owner', 'repo', 'main', RED, 1000);
    cache.set('owner', 'repo', 'main', RED, 0);
    cache.set('owner', 'repo', 'main', RED, -1);
    cache.set('owner', 'repo', 'main', RED, Number.NaN);
    expect(cache.get('owner', 'repo', 'main', 1000)).toBeUndefined();
    // Over-long identifiers were refused at set, so nothing is served at the long key.
    const longOwner = 'a'.repeat(MAX_CACHE_IDENTIFIER_LENGTH + 1);
    const longRepo = 'r'.repeat(MAX_CACHE_IDENTIFIER_LENGTH + 1);
    expect(cache.get(longOwner, 'repo', 'main', 1000)).toBeUndefined();
    expect(cache.get('owner', longRepo, 'main', 1000)).toBeUndefined();
    // An identifier of exactly the maximum length is accepted.
    const maxOwner = 'a'.repeat(MAX_CACHE_IDENTIFIER_LENGTH);
    cache.set(maxOwner, 'repo', 'main', RED, 1000);
    expect(cache.get(maxOwner, 'repo', 'main', 1000)).toEqual(RED);
    // A valid entry with a non-positive read time is never served.
    cache.set('owner', 'repo', 'main', RED, 1000);
    expect(cache.get('owner', 'repo', 'main', 0)).toBeUndefined();
    expect(cache.get('owner', 'repo', 'main', 999)).toBeUndefined();
    expect(cache.get('owner', 'repo', 'main', 1000)).toEqual(RED);
  });

  it('evicts the oldest entry when maxEntries is reached', () => {
    const cache = new BaseBranchCiCache(types.isProxy, { maxEntries: 2 });
    cache.set('owner', 'repo', 'main', RED, 1000);
    cache.set('owner', 'repo', 'chain/one', GREEN, 1001);
    cache.set('owner', 'repo', 'chain/two', PENDING, 1002);
    expect(cache.get('owner', 'repo', 'main', 1002)).toBeUndefined();
    expect(cache.get('owner', 'repo', 'chain/one', 1002)).toEqual(GREEN);
    expect(cache.get('owner', 'repo', 'chain/two', 1002)).toEqual(PENDING);
  });

  it('falls back to bounded defaults for invalid or hostile options', () => {
    const cache = new BaseBranchCiCache(types.isProxy, { ttlMs: 500_000, maxEntries: 100_000 });
    cache.set('owner', 'repo', 'main', RED, 1000);
    // The out-of-range ttl fell back to the 60_000 default, not 500_000.
    expect(cache.get('owner', 'repo', 'main', 60_000)).toEqual(RED);
    expect(cache.get('owner', 'repo', 'main', 61_000)).toBeUndefined();
    // maxEntries fell back to 32, so the 33rd distinct key evicts the oldest.
    const bounded = new BaseBranchCiCache(types.isProxy, { maxEntries: 100_000 });
    for (let index = 0; index < 33; index += 1) {
      bounded.set('owner', `repo-${index}`, 'main', RED, 1000);
    }
    expect(bounded.get('owner', 'repo-0', 'main', 2000)).toBeUndefined();
    expect(bounded.get('owner', 'repo-32', 'main', 2000)).toEqual(RED);
  });

  it('is a no-op for hostile classifications without storing anything', () => {
    const cache = new BaseBranchCiCache(types.isProxy);
    let ran = false;
    const getter: Record<string, unknown> = { ...RED };
    Object.defineProperty(getter, 'state', {
      enumerable: true,
      get() {
        ran = true;
        return 'red';
      },
    });
    cache.set('owner', 'repo', 'main', getter as unknown as BaseCiClassification, 1000);
    expect(ran).toBe(false);
    const { proxy: revoked, revoke } = Proxy.revocable({ ...RED }, {});
    revoke();
    cache.set('owner', 'repo', 'main', revoked as unknown as BaseCiClassification, 1000);
    cache.set('owner', 'repo', 'main', { ...RED, extra: true } as unknown as BaseCiClassification, 1000);
    cache.set('owner', 'repo', 'main', null as unknown as BaseCiClassification, 1000);
    cache.set('owner', 'repo', 'main', 'red' as unknown as BaseCiClassification, 1000);
    const sparse: unknown[] = [];
    sparse[5] = 'x';
    cache.set('owner', 'repo', 'main', sparse as unknown as BaseCiClassification, 1000);
    expect(cache.get('owner', 'repo', 'main', 1000)).toBeUndefined();
  });

  it('is a no-op when the classification carries a reserved own key', () => {
    const cache = new BaseBranchCiCache(types.isProxy);
    const reserved = { ...RED } as Record<string, unknown>;
    Object.defineProperty(reserved, '__proto__', {
      value: 'x',
      writable: true,
      enumerable: true,
      configurable: true,
    });
    cache.set('owner', 'repo', 'main', reserved as unknown as BaseCiClassification, 1000);
    const constructorKey = { ...RED, constructor: null } as unknown as BaseCiClassification;
    cache.set('owner', 'repo', 'main', constructorKey, 1000);
    expect(cache.get('owner', 'repo', 'main', 1000)).toBeUndefined();
  });

  it('serves an unknown-notice classification that passes the cross-check', () => {
    const cache = new BaseBranchCiCache(types.isProxy);
    cache.set('owner', 'repo', 'main', UNKNOWN, 1000);
    expect(cache.get('owner', 'repo', 'main', 1000)).toEqual(UNKNOWN);
  });

  it('serves a frozen copy so mutating a returned classification does not alter the cache', () => {
    const cache = new BaseBranchCiCache(types.isProxy);
    cache.set('owner', 'repo', 'main', RED, 1000);
    const served = cache.get('owner', 'repo', 'main', 1000);
    expect(served).toBeDefined();
    expect(Object.isFrozen(served)).toBe(true);
    // Mutating the returned object must not touch the stored entry.
    const mutated = cache.get('owner', 'repo', 'main', 1001) as BaseCiClassification;
    try {
      (mutated as { holdDispatch: boolean }).holdDispatch = false;
    } catch {
      // Frozen objects may reject the write in strict mode; either way the
      // stored value must still read as the original classification.
    }
    expect(cache.get('owner', 'repo', 'main', 1002)).toEqual(RED);
    // Even if the copy were somehow unfrozen, it is a distinct object: a
    // mutation of one served copy never leaks into another served copy.
    expect(cache.get('owner', 'repo', 'main', 1003)).not.toBe(mutated);
  });
});
