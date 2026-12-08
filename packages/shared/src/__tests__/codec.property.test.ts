import fc from 'fast-check';
import { types } from 'node:util';
import { expect, it } from 'vitest';
import { createCodec } from '../codec.js';

const env = { isProxy: types.isProxy };

const PROPERTY_SCHEMA = {
  kind: 'object',
  exact: true,
  fields: {
    id: { kind: 'string', maxLength: 64, pattern: '[a-z0-9_-]*' },
    count: { kind: 'integer', min: -1000, max: 1000 },
    score: { kind: 'number', min: -1000, max: 1000 },
    active: { kind: 'boolean' },
    role: { kind: 'enum', values: ['alpha', 'beta', 'gamma'] },
    version: { kind: 'literal', value: 'v1' },
    tag: { optional: { kind: 'string', maxLength: 32 } },
    note: { optional: { kind: 'string', maxLength: 64 } },
    items: { kind: 'array', maxItems: 8, items: { kind: 'integer', min: 0, max: 100 } },
  },
} as const;

const codec = createCodec('property', PROPERTY_SCHEMA, env);

const PROPERTY_OPTIONS = {
  numRuns: 100,
  reporter: (details: { failed: boolean }) => {
    if (details.failed) {
      throw new Error('property failed');
    }
  },
} as const;

const validValue = fc.record({
  // Bounded to the schema: strings at most 64 units, matching the pattern.
  id: fc.string({ maxLength: 64 }).filter((s) => /^[a-z0-9_-]*$/.test(s)),
  count: fc.integer({ min: -1000, max: 1000 }),
  // Non-finite and -0 are refused by the snapshot kernel, so exclude them.
  score: fc.double({ min: -1000, max: 1000, noNaN: true }).filter((n) => !Object.is(n, -0)),
  active: fc.boolean(),
  role: fc.constantFrom('alpha', 'beta', 'gamma'),
  version: fc.constant('v1'),
  items: fc.array(fc.integer({ min: 0, max: 100 }), { maxLength: 8 }),
});

const validObject = fc.tuple(validValue, fc.option(fc.string({ maxLength: 32 }), { nil: undefined }), fc.option(fc.string({ maxLength: 64 }), { nil: undefined })).map(([base, tag, note]) => {
  const value: Record<string, unknown> = { ...base };
  if (tag !== undefined) {
    value['tag'] = tag;
  }
  if (note !== undefined) {
    value['note'] = note;
  }
  return value;
});

it('round-trips any valid value as a null-prototype deep-frozen result', () => {
  fc.assert(
    fc.property(validObject, (value) => {
      const result = codec.decode(value);
      if (!result.ok) {
        throw new Error('property failed');
      }
      expect(result.value).toEqual(value);
      expect(Object.getPrototypeOf(result.value)).toBeNull();
      expect(Object.isFrozen(result.value)).toBe(true);
      // The result is deep-frozen: the nested items array is frozen as well.
      expect(Object.isFrozen(result.value['items'])).toBe(true);
    }),
    PROPERTY_OPTIONS,
  );
});

it('refuses any valid object with one extra unknown key as unknown-key', () => {
  const extraKey = fc
    .string({ minLength: 1, maxLength: 32 })
    .filter((k) => k !== '__proto__' && k !== 'constructor' && k !== 'prototype' && !Object.hasOwn(PROPERTY_SCHEMA.fields, k));
  fc.assert(
    fc.property(validObject, extraKey, (value, extra) => {
      const hostile: Record<string, unknown> = { ...value };
      Object.defineProperty(hostile, extra, { value: 1, writable: true, enumerable: true, configurable: true });
      expect(codec.decode(hostile)).toEqual({ ok: false, reason: 'unknown-key', path: null });
    }),
    PROPERTY_OPTIONS,
  );
});

it('refuses any valid object with a reserved key as reserved-key', () => {
  fc.assert(
    fc.property(validObject, fc.constantFrom('__proto__', 'constructor', 'prototype'), (value, reservedKey) => {
      const hostile: Record<string, unknown> = { ...value };
      Object.defineProperty(hostile, reservedKey, { value: 1, writable: true, enumerable: true, configurable: true });
      expect(codec.decode(hostile)).toEqual({ ok: false, reason: 'reserved-key', path: null });
    }),
    PROPERTY_OPTIONS,
  );
});
