import { describe, expect, it } from 'vitest';

import { parsePrepareArgv } from '../parse.js';

/** A synthetic path root used only to assert the error prefix; no private detail. */
const PATH = 'policy.merge.repos["acme/web"].prepare';

interface ParseOutcome {
  readonly result: readonly string[] | undefined;
  readonly errors: readonly string[];
}

/** Every case gets a fresh accumulator, as the parser contract requires. */
function parse(value: unknown): ParseOutcome {
  const errors: string[] = [];
  const result = parsePrepareArgv(value, PATH, errors);
  return { result, errors };
}

/**
 * Errors legitimately echo the field path, which contains quotes; strip it so
 * a "never echoes the token" check inspects only the message itself.
 */
function messages(errors: readonly string[]): string {
  return errors.map((error) => error.slice(PATH.length)).join(' ');
}

/** Calls the parser once and proves on the spot that it did not throw. */
function parseWithoutThrowing(value: unknown): ParseOutcome {
  let captured: ParseOutcome | undefined;
  expect(() => {
    captured = parse(value);
  }).not.toThrow();
  if (captured === undefined) {
    throw new Error('parser returned without an outcome');
  }
  return captured;
}

describe('parsePrepareArgv (VC07r)', () => {
  it('returns an equal argv with an empty errors accumulator for a valid install command', () => {
    // A constant parser fails this: a valid argv must pass through unchanged.
    const argv = ['yarn', 'install', '--frozen-lockfile'];
    const { result, errors } = parse(argv);
    expect(result).toEqual(argv);
    expect(errors).toEqual([]);
  });

  it('returns undefined when input is undefined and pushes no error', () => {
    // Cost: O(1) — one identity check, no scan and no accumulator write.
    const { result, errors } = parse(undefined);
    expect(result).toBeUndefined();
    expect(errors).toEqual([]);
  });

  it('refuses non-array, array-like, and prototype-polluting-key inputs with must be an array', () => {
    // Cost: O(1) — a single Array.isArray probe decides every case, so the
    // billion-entry array-like costs the same as a primitive. No element is read.
    const values: readonly unknown[] = [
      'yarn',
      {},
      null,
      new Set(['yarn']),
      { length: 1_000_000_000, 0: 'yarn' },
      { ['__proto__']: ['yarn'] },
      { constructor: ['yarn'] },
      { prototype: ['yarn'] },
    ];
    for (const value of values) {
      const { result, errors } = parse(value);
      expect(result).toBeUndefined();
      expect(errors).toEqual([`${PATH}: must be an array`]);
    }
  });

  it('refuses throwing-trap, revoked, and inconsistent-length proxies without throwing', () => {
    // Cost: O(1) for the array/length probe — one Array.isArray call and one
    // `length` read. The cached length means a second `length` trap never fires.
    const throwing = new Proxy(['yarn'], {
      getPrototypeOf: () => {
        throw new Error('getPrototypeOf trap ran');
      },
      get: (target, key) => {
        if (key === 'length') {
          throw new Error('length trap ran');
        }
        return Reflect.get(target, key);
      },
    });
    const throwingOutcome = parseWithoutThrowing(throwing);
    expect(throwingOutcome.result).toBeUndefined();
    expect(throwingOutcome.errors).toEqual([`${PATH}: must be an array`]);

    const revocable = Proxy.revocable(['yarn'], {});
    revocable.revoke();
    const revokedOutcome = parseWithoutThrowing(revocable.proxy);
    expect(revokedOutcome.result).toBeUndefined();
    expect(revokedOutcome.errors).toEqual([`${PATH}: must be an array`]);

    let lengthReads = 0;
    const inconsistent = new Proxy(['yarn', ''], {
      get: (target, key) => {
        if (key === 'length') {
          lengthReads += 1;
          if (lengthReads > 1) {
            throw new Error('second length read');
          }
          return 2;
        }
        return Reflect.get(target, key);
      },
    });
    const inconsistentOutcome = parseWithoutThrowing(inconsistent);
    expect(inconsistentOutcome.result).toBeUndefined();
    expect(inconsistentOutcome.errors).toEqual([`${PATH}[1]: must be a non-empty string`]);
    // The single cached read is the whole point of the fix.
    expect(lengthReads).toBe(1);
  });

  it('refuses a proxy whose length is NaN with a length-bound error', () => {
    // Cost: O(1) — the integer check rejects the malformed cached length before
    // the loop or any element descriptor read, and never reads length again.
    let lengthReads = 0;
    const invalidLength = new Proxy(['yarn'], {
      get: (target, key) => {
        if (key === 'length') {
          lengthReads += 1;
          return Number.NaN;
        }
        return Reflect.get(target, key);
      },
    });
    const { result, errors } = parseWithoutThrowing(invalidLength);
    expect(result).toBeUndefined();
    expect(errors).toEqual([`${PATH}: must hold 1 to 32 entries`]);
    expect(lengthReads).toBe(1);
  });

  it('refuses empty arrays and 33-entry arrays before reading any element', () => {
    // Cost: O(1) — the length bound is checked before any element or getter is
    // touched, so 33 throwing getters cost the same as an empty array.
    const empty = parse([]);
    expect(empty.result).toBeUndefined();
    expect(empty.errors).toEqual([`${PATH}: must hold 1 to 32 entries`]);

    let getterCalls = 0;
    const oversized: unknown[] = new Array(33);
    for (let index = 0; index < 33; index += 1) {
      Object.defineProperty(oversized, index, {
        enumerable: true,
        get: () => {
          getterCalls += 1;
          throw new Error('element getter ran');
        },
      });
    }
    const { result, errors } = parse(oversized);
    expect(result).toBeUndefined();
    expect(errors).toEqual([`${PATH}: must hold 1 to 32 entries`]);
    expect(getterCalls).toBe(0);
  });

  it('refuses holes, element getters, throwing descriptor traps, non-strings, empty, and whitespace-only elements', () => {
    // Cost: O(1) per element — one own-property descriptor read and no getter
    // call — bounded to at most 32 elements by the length check above.
    const sparse: unknown[] = new Array(2);
    sparse[1] = 'x';
    const sparseOutcome = parse(sparse);
    expect(sparseOutcome.result).toBeUndefined();
    expect(sparseOutcome.errors).toEqual([`${PATH}[0]: must be a non-empty string`]);

    let getterCalls = 0;
    const withGetter = ['yarn', 'build'];
    Object.defineProperty(withGetter, 1, {
      enumerable: true,
      get: () => {
        getterCalls += 1;
        return 'build';
      },
    });
    const getterOutcome = parse(withGetter);
    expect(getterOutcome.result).toBeUndefined();
    expect(getterOutcome.errors).toEqual([`${PATH}[1]: must be a non-empty string`]);
    expect(getterCalls).toBe(0);

    const descriptorTrap = new Proxy(['yarn', 'build'], {
      getOwnPropertyDescriptor: () => {
        throw new Error('descriptor trap ran');
      },
    });
    const trapOutcome = parseWithoutThrowing(descriptorTrap);
    expect(trapOutcome.result).toBeUndefined();
    expect(trapOutcome.errors).toEqual([
      `${PATH}[0]: must be a non-empty string`,
      `${PATH}[1]: must be a non-empty string`,
    ]);

    for (const { value, index } of [
      { value: ['yarn', 42], index: 1 },
      { value: ['yarn', ''], index: 1 },
      { value: ['yarn', '   '], index: 1 },
    ]) {
      const outcome = parse(value);
      expect(outcome.result).toBeUndefined();
      expect(outcome.errors).toEqual([`${PATH}[${index}]: must be a non-empty string`]);
    }
  });

  it('accepts 32-entry argv and 256-char token, refuses 257-char token', () => {
    // Cost: O(n) for n <= 32 elements, with an O(1) length check before the
    // secret and forbidden-character scans run on any token.
    const wideArgv = Array.from({ length: 32 }, (_, index) => (index === 0 ? 'yarn' : `s${index}`));
    const wideOutcome = parse(wideArgv);
    expect(wideOutcome.result).toEqual(wideArgv);
    expect(wideOutcome.errors).toEqual([]);

    const bounded = ['yarn', 'a'.repeat(256)];
    const boundedOutcome = parse(bounded);
    expect(boundedOutcome.result).toEqual(bounded);
    expect(boundedOutcome.errors).toEqual([]);

    const tooLong = ['yarn', 'a'.repeat(257)];
    const longOutcome = parse(tooLong);
    expect(longOutcome.result).toBeUndefined();
    expect(longOutcome.errors).toEqual([`${PATH}[1]: must be at most 256 characters`]);
  });

  it('refuses secret-shaped tokens without echoing the token', () => {
    // Cost: bounded by the 256-char token cap and at most 32 tokens.
    // The synthetic shapes from merge-policy.test.ts, joined in pieces so the
    // source never carries a credential-shaped literal.
    for (const token of [
      'ghp_' + '1234567890abcdefghijklmnopqrstuvwx',
      'sk-' + '1234567890abcdefghijklmnop',
    ]) {
      const { result, errors } = parse(['yarn', token]);
      expect(result).toBeUndefined();
      expect(errors).toEqual([`${PATH}[1]: must not look like a credential or secret`]);
      expect(messages(errors)).not.toContain(token);
    }
  });

  it('refuses tokens with whitespace, control characters, or shell metacharacters without echoing', () => {
    // Cost: bounded by the 256-char token cap and at most 32 tokens.
    for (const token of ['a b', ';', '|', '$', '`', "'", '"', '\\', 'a\nb', 'a\0b']) {
      const { result, errors } = parse(['yarn', token]);
      expect(result).toBeUndefined();
      expect(errors).toEqual([
        `${PATH}[1]: must not contain whitespace, control characters or shell metacharacters`,
      ]);
      expect(messages(errors)).not.toContain(token);
    }
  });

  it('refuses flag prefix, dot, and parent traversal at index 0 while allowing them at index 1', () => {
    // Cost: O(1) prefix checks plus one bounded regex test on a <= 256-char token.
    for (const token of ['-x', '.', '..', '../bin/x']) {
      const bad = parse([token, 'install']);
      expect(bad.result).toBeUndefined();
      expect(bad.errors).toEqual([
        `${PATH}[0]: must be an executable name or path without flag prefix or parent traversal`,
      ]);

      const good = parse(['yarn', token]);
      expect(good.result).toEqual(['yarn', token]);
      expect(good.errors).toEqual([]);
    }
  });

  it('reports every bad index and returns undefined when any element fails', () => {
    // Cost: one pass over at most 32 elements; every bad index is reported in
    // order and the whole argv is refused rather than returning a partial one.
    const { result, errors } = parse(['-x', '', 'ok', 'a;b']);
    expect(result).toBeUndefined();
    expect(errors).toEqual([
      `${PATH}[0]: must be an executable name or path without flag prefix or parent traversal`,
      `${PATH}[1]: must be a non-empty string`,
      `${PATH}[3]: must not contain whitespace, control characters or shell metacharacters`,
    ]);
  });
});
