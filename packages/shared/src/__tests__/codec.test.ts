import { types } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import {
  createCodec,
  InvalidCodecSchemaError,
  MAX_PATTERN_LENGTH,
  MAX_SCHEMA_ENUM_VALUES,
  MAX_SCHEMA_ENUM_VALUES_TOTAL,
  MAX_SCHEMA_NODES,
  MAX_SCHEMA_STRING_LENGTH,
} from '../codec.js';
import type { CodecEnv, DecodeRefusalReason, DecodeResult, RootCodecSchema, Validated } from '../codec.js';
import { MAX_DEPTH, MAX_SCHEMA_FIELDS } from '../plain-record.js';
import { DEFAULT_PLAIN_DATA_LIMITS } from '../plain-data-snapshot.js';
import { ADVERSARIAL_CORPUS, runAdversarialCorpus } from '../adversarial-corpus.js';

const env: CodecEnv = { isProxy: types.isProxy };

function make(schema: unknown, schemaId = 'test.schema', codecEnv: CodecEnv = env) {
  return createCodec(schemaId, schema as RootCodecSchema, codecEnv);
}

function expectInvalid(action: () => unknown): void {
  let thrown: unknown;
  try {
    action();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(InvalidCodecSchemaError);
  expect((thrown as InvalidCodecSchemaError).name).toBe('InvalidCodecSchemaError');
}

function objectOf(fields: Record<string, unknown>): Record<string, unknown> {
  return { kind: 'object', exact: true, fields };
}

function trapCountingProxy<T extends object>(target: T): { proxy: T; trapCount: () => number } {
  let count = 0;
  const handler = new Proxy({} as ProxyHandler<T>, {
    get(handlerTarget, property) {
      count += 1;
      return Reflect.get(handlerTarget, property);
    },
  });
  return { proxy: new Proxy(target, handler), trapCount: () => count };
}

function expectDeepFrozenNullProto(value: unknown): void {
  if (typeof value !== 'object' || value === null) {
    return;
  }
  expect(Object.isFrozen(value)).toBe(true);
  if (!Array.isArray(value)) {
    expect(Object.getPrototypeOf(value)).toBeNull();
  }
  for (const child of Object.values(value)) {
    expectDeepFrozenNullProto(child);
  }
}

function expectRefusal(
  result: DecodeResult<unknown>,
  reason: string,
  path: string | null,
): void {
  expect(result).toEqual({ ok: false, reason, path });
  expect(Object.isFrozen(result)).toBe(true);
}

const FULL_SCHEMA = objectOf({
  name: { kind: 'string', maxLength: 5, pattern: '[a-z]+' },
  count: { kind: 'integer', min: 0, max: 10 },
  ratio: { kind: 'number', min: 0, max: 1 },
  active: { kind: 'boolean' },
  mode: { kind: 'literal', value: 'fast' },
  color: { kind: 'enum', values: ['red', 'green'] },
  tags: { kind: 'array', items: { kind: 'string' }, maxItems: 2 },
  nested: { optional: objectOf({ x: { kind: 'integer' } }) },
});

function validInput(): Record<string, unknown> {
  return {
    name: 'abc',
    count: 3,
    ratio: 0.5,
    active: true,
    mode: 'fast',
    color: 'red',
    tags: ['a', 'b'],
  };
}

describe('createCodec', () => {
  it('decodes a valid input into a deep-frozen null-prototype value', () => {
    const codec = make(FULL_SCHEMA, 'full');
    expect(codec.schemaId).toBe('full');
    const input = { ...validInput(), nested: { x: 7 } };
    const result = codec.decode(input);
    expect(result.ok).toBe(true);
    expect(Object.isFrozen(result)).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value).toEqual(input);
    expectDeepFrozenNullProto(result.value);
    expect(result.value).not.toBe(input);

    const withoutOptional = codec.decode(validInput());
    expect(withoutOptional.ok).toBe(true);
    if (withoutOptional.ok) {
      expect(Object.hasOwn(withoutOptional.value, 'nested')).toBe(false);
      expectDeepFrozenNullProto(withoutOptional.value);
    }
  });

  it('accepts a root array schema and a null-prototype optional wrapper', () => {
    const wrapper = Object.assign(Object.create(null) as object, { optional: { kind: 'boolean' } });
    const array = make({ kind: 'array', items: objectOf({ flag: wrapper }) });
    const result = array.decode([{ flag: true }, {}]);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expectDeepFrozenNullProto(result.value);
      expect(Array.isArray(result.value)).toBe(true);
    }
  });

  it('rejects invalid schemaId and non-plain or proxy root schemas', () => {
    const good = objectOf({});
    for (const id of ['', ' a', 'a ', '\tid', 'x'.repeat(MAX_SCHEMA_STRING_LENGTH + 1)]) {
      expectInvalid(() => make(good, id));
    }
    expectInvalid(() => make(good, 5 as unknown as string));
    expectInvalid(() => createCodec(undefined as unknown as string, good as RootCodecSchema, env));
    expect(make(good, 'x'.repeat(MAX_SCHEMA_STRING_LENGTH)).schemaId.length).toBe(
      MAX_SCHEMA_STRING_LENGTH,
    );

    class SchemaClass {
      kind = 'object';
      exact = true;
      fields = {};
    }
    const rootRefused: unknown[] = [
      null,
      undefined,
      'object',
      5,
      [],
      [good],
      new SchemaClass(),
      new Proxy(good, {}),
      Proxy.revocable({}, {}).proxy,
      { kind: 'string' },
      { kind: 'boolean' },
      { kind: 'object', fields: {} },
      { kind: 'object', exact: false, fields: {} },
      { kind: 'object', exact: 'true', fields: {} },
      { kind: 'object', exact: true },
      { kind: 'array' },
      { kind: 'unknown' },
      { kind: '__proto__' },
      {},
      { kind: 'object', exact: true, fields: {}, extra: 1 },
      { kind: 'object', exact: true, fields: [] },
      { kind: 'object', exact: true, fields: new Proxy({}, {}) },
    ];
    for (const schema of rootRefused) {
      expectInvalid(() => make(schema));
    }
    const symbolKeyed = { kind: 'object', exact: true, fields: {}, [Symbol('s')]: 1 };
    expectInvalid(() => make(symbolKeyed));
    const accessorKind = Object.defineProperty({ exact: true, fields: {} }, 'kind', {
      enumerable: true,
      get: () => 'object',
    });
    expectInvalid(() => make(accessorKind));
    const nullProto = Object.assign(Object.create(null) as object, good);
    expect(make(nullProto).schemaId).toBe('test.schema');
  });

  it('treats throwing or non-false env.isProxy during schema validation as InvalidCodecSchemaError', () => {
    const good = objectOf({});
    const badDetectors: unknown[] = [
      undefined,
      null,
      'function',
      42,
      () => true,
      () => undefined,
      () => 0,
      () => 'false',
      () => null,
      () => {
        throw new Error('detector failure');
      },
    ];
    for (const isProxy of badDetectors) {
      expectInvalid(() => make(good, 'test.schema', { isProxy } as unknown as CodecEnv));
    }
    const accessorEnv = Object.defineProperty({}, 'isProxy', {
      enumerable: true,
      get: () => types.isProxy,
    }) as CodecEnv;
    expectInvalid(() => make(good, 'test.schema', accessorEnv));
    expectInvalid(() => make(good, 'test.schema', null as unknown as CodecEnv));
    expectInvalid(() => createCodec('test.schema', good as RootCodecSchema, undefined as unknown as CodecEnv));

    let calls = 0;
    const falseEnv: CodecEnv = {
      isProxy: () => {
        calls += 1;
        return false;
      },
    };
    expect(make(objectOf({ a: { kind: 'boolean' } }), 'test.schema', falseEnv).schemaId).toBe(
      'test.schema',
    );
    expect(calls).toBeGreaterThan(0);
  });

  it('refuses Proxy optional field wrappers before inspecting kind or ownKeys', () => {
    const { proxy, trapCount } = trapCountingProxy({ optional: { kind: 'boolean' } });
    expectInvalid(() => make(objectOf({ a: proxy })));
    expect(trapCount()).toBe(0);

    const kindProbe = trapCountingProxy({ kind: 'boolean' });
    expectInvalid(() => make(objectOf({ a: kindProbe.proxy })));
    expect(kindProbe.trapCount()).toBe(0);

    const order: string[] = [];
    const orderedEnv: CodecEnv = {
      isProxy: (value) => {
        order.push(typeof value === 'object' && value !== null && 'optional' in value ? 'wrapper' : 'other');
        return types.isProxy(value);
      },
    };
    expect(make(objectOf({ a: { optional: { kind: 'boolean' } } }), 'order', orderedEnv).schemaId).toBe(
      'order',
    );
    expect(order[2]).toBe('wrapper');

    const revoked = Proxy.revocable({ optional: { kind: 'boolean' } }, {});
    revoked.revoke();
    expectInvalid(() => make(objectOf({ a: revoked.proxy })));
  });

  it('refuses class-instance optional field wrappers', () => {
    class Wrapper {
      optional = { kind: 'boolean' };
    }
    const instance = new Wrapper();
    expect(Reflect.ownKeys(instance)).toEqual(['optional']);
    expectInvalid(() => make(objectOf({ a: instance })));

    class Schema {
      kind = 'boolean';
    }
    expectInvalid(() => make(objectOf({ a: new Schema() })));
  });

  it('refuses malformed optional wrappers and optional outside object.fields', () => {
    const boolean = { kind: 'boolean' };
    const nonEnumerable = Object.defineProperty({}, 'optional', { value: boolean, enumerable: false });
    const accessor = Object.defineProperty({}, 'optional', { enumerable: true, get: () => boolean });
    const symbolKeyed = { optional: boolean, [Symbol('extra')]: 1 };
    const malformed: unknown[] = [
      { optional: true },
      { optional: false },
      { optional: null },
      { optional: undefined },
      { optional: 'boolean' },
      { optional: [boolean] },
      { optional: {} },
      { optional: new Proxy(boolean, {}) },
      { optional: boolean, extra: 1 },
      { optional: boolean, kind: 'boolean' },
      { kind: 'boolean', optional: boolean },
      { optional: { optional: boolean } },
      {},
      [],
      [boolean],
      null,
      'optional',
      nonEnumerable,
      accessor,
      symbolKeyed,
    ];
    for (const wrapper of malformed) {
      expectInvalid(() => make(objectOf({ a: wrapper })));
    }

    expectInvalid(() => make({ kind: 'array', items: { optional: boolean } }));
    expectInvalid(() => make({ optional: objectOf({}) }));
    expectInvalid(() => make(objectOf({ a: { kind: 'array', items: { optional: boolean } } })));
    expectInvalid(() => make(objectOf({ a: { optional: { kind: 'array', items: { optional: boolean } } } })));
    expectInvalid(() => make(objectOf({ a: { optional: objectOf({ b: { optional: { optional: boolean } } }) } })));
    expectInvalid(() => make(objectOf({ a: { kind: 'boolean', optional: true } })));
  });

  it('enforces depth, field, node, string-length, and enum-count caps', () => {
    const nestedArrays = (levels: number): unknown => {
      let node: unknown = { kind: 'boolean' };
      for (let i = 0; i < levels; i += 1) {
        node = { kind: 'array', items: node };
      }
      return node;
    };
    expect(make(nestedArrays(MAX_DEPTH - 1)).schemaId).toBe('test.schema');
    expectInvalid(() => make(nestedArrays(MAX_DEPTH)));

    const optionalChain = (objects: number): unknown => {
      let node: unknown = objectOf({ leaf: { kind: 'boolean' } });
      for (let i = 1; i < objects; i += 1) {
        node = objectOf({ a: { optional: node } });
      }
      return node;
    };
    expect(make(optionalChain(MAX_DEPTH - 1)).schemaId).toBe('test.schema');
    expectInvalid(() => make(optionalChain(MAX_DEPTH)));

    const manyFields = (count: number): unknown => {
      const fields: Record<string, unknown> = {};
      for (let i = 0; i < count; i += 1) {
        fields[`f${i}`] = { kind: 'boolean' };
      }
      return objectOf(fields);
    };
    expect(make(manyFields(MAX_SCHEMA_FIELDS)).schemaId).toBe('test.schema');
    expectInvalid(() => make(manyFields(MAX_SCHEMA_FIELDS + 1)));

    const groups = (count: number): unknown => {
      const group = (): unknown => {
        const fields: Record<string, unknown> = {};
        for (let i = 0; i < 8; i += 1) {
          fields[`b${i}`] = { kind: 'boolean' };
        }
        return objectOf(fields);
      };
      const fields: Record<string, unknown> = {};
      for (let i = 0; i < count; i += 1) {
        fields[`g${i}`] = group();
      }
      return objectOf(fields);
    };
    const withinNodes = Math.floor((MAX_SCHEMA_NODES - 1) / 9);
    expect(make(groups(withinNodes)).schemaId).toBe('test.schema');
    expectInvalid(() => make(groups(withinNodes + 1)));

    const longName = 'n'.repeat(MAX_SCHEMA_STRING_LENGTH + 1);
    expect(make(objectOf({ ['n'.repeat(MAX_SCHEMA_STRING_LENGTH)]: { kind: 'boolean' } })).schemaId).toBe(
      'test.schema',
    );
    expectInvalid(() => make(objectOf({ [longName]: { kind: 'boolean' } })));
    expectInvalid(() => make(objectOf({ a: { kind: 'literal', value: longName } })));
    expectInvalid(() => make(objectOf({ a: { kind: 'enum', values: ['ok', longName] } })));
    expect(
      make(objectOf({ a: { kind: 'literal', value: 'l'.repeat(MAX_SCHEMA_STRING_LENGTH) } })).schemaId,
    ).toBe('test.schema');

    for (const reserved of ['__proto__', 'constructor', 'prototype']) {
      const fields = Object.defineProperty({}, reserved, {
        value: { kind: 'boolean' },
        enumerable: true,
      });
      expectInvalid(() => make(objectOf(fields)));
    }

    const values = (count: number): string[] => Array.from({ length: count }, (_, i) => `v${i}`);
    const enumField = (count: number): unknown => ({ kind: 'enum', values: values(count) });
    expect(make(objectOf({ a: enumField(MAX_SCHEMA_ENUM_VALUES) })).schemaId).toBe('test.schema');
    expectInvalid(() => make(objectOf({ a: enumField(MAX_SCHEMA_ENUM_VALUES + 1) })));
    expectInvalid(() => make(objectOf({ a: enumField(0) })));

    const enums = (count: number): unknown => {
      const fields: Record<string, unknown> = {};
      for (let i = 0; i < count; i += 1) {
        fields[`e${i}`] = enumField(MAX_SCHEMA_ENUM_VALUES);
      }
      return objectOf(fields);
    };
    const withinTotal = MAX_SCHEMA_ENUM_VALUES_TOTAL / MAX_SCHEMA_ENUM_VALUES;
    expect(make(enums(withinTotal)).schemaId).toBe('test.schema');
    expectInvalid(() => make(enums(withinTotal + 1)));

    const badEnumValues: unknown[] = [
      'red',
      null,
      [1],
      [null],
      [{}],
      new Proxy(['a'], {}),
      Object.assign(['a'], { extra: 1 }),
      // eslint-disable-next-line no-sparse-arrays -- a hole is the hostile shape under test
      ['a', , 'b'],
    ];
    for (const bad of badEnumValues) {
      expectInvalid(() => make(objectOf({ a: { kind: 'enum', values: bad } })));
    }
    expectInvalid(() => make(objectOf({ a: { kind: 'enum' } })));
  });

  it('enforces numeric, literal, maxLength, and maxItems bounds', () => {
    const field = (schema: unknown) => (): unknown => make(objectOf({ a: schema }));

    for (const bad of [Number.NaN, Infinity, -Infinity, -0, '1', null, {}]) {
      expectInvalid(field({ kind: 'number', min: bad }));
      expectInvalid(field({ kind: 'number', max: bad }));
      expectInvalid(field({ kind: 'integer', min: bad }));
    }
    expectInvalid(field({ kind: 'integer', min: 1.5 }));
    expectInvalid(field({ kind: 'integer', max: 2 ** 53 }));
    expectInvalid(field({ kind: 'integer', min: undefined }));
    expectInvalid(field({ kind: 'number', min: 2, max: 1 }));
    expectInvalid(field({ kind: 'integer', min: 2, max: 1 }));
    expect(field({ kind: 'number', min: 1.5, max: 2.5 })()).toBeDefined();
    expect(field({ kind: 'integer', min: -5, max: -5 })()).toBeDefined();
    expect(field({ kind: 'number' })()).toBeDefined();

    for (const bad of [-1, 1.5, -0, 16_385, Number.NaN, Infinity, '5', null, 2 ** 53, undefined]) {
      expectInvalid(field({ kind: 'string', maxLength: bad }));
    }
    expect(field({ kind: 'string', maxLength: 0 })()).toBeDefined();
    expect(field({ kind: 'string', maxLength: 16_384 })()).toBeDefined();

    for (const bad of [-1, 1.5, -0, 1_025, Number.NaN, Infinity, '5', null, undefined]) {
      expectInvalid(field({ kind: 'array', items: { kind: 'boolean' }, maxItems: bad }));
    }
    expect(field({ kind: 'array', items: { kind: 'boolean' }, maxItems: 0 })()).toBeDefined();
    expect(field({ kind: 'array', items: { kind: 'boolean' }, maxItems: 1_024 })()).toBeDefined();
    expectInvalid(field({ kind: 'array' }));
    expectInvalid(field({ kind: 'array', items: 'boolean' }));

    for (const bad of [Number.NaN, Infinity, -Infinity, -0, {}, [], undefined, 5n, Symbol('s'), () => 1]) {
      expectInvalid(field({ kind: 'literal', value: bad }));
    }
    expectInvalid(field({ kind: 'literal' }));
    for (const good of ['x', '', 0, 1.5, -3, true, false, null]) {
      expect(field({ kind: 'literal', value: good })()).toBeDefined();
    }

    expectInvalid(field({ kind: 'boolean', extra: true }));
    expectInvalid(field({ kind: 'string', min: 1 }));
    expectInvalid(field({ kind: 'number', maxLength: 1 }));
  });

  it('rejects malformed, early-closing, and native-RegExp-invalid patterns', () => {
    const field = (pattern: unknown) => (): unknown =>
      make(objectOf({ a: { kind: 'string', pattern } }));

    // Early-closing and malformed patterns: refused as a whole, layer by layer.
    for (const pattern of ['a)|(|b', 'x)|(.*', '[])|(|[]', '(', '[', '*', '\\', 'a{2,1}']) {
      expectInvalid(field(pattern));
    }
    // Rejected by the native engine alone: duplicate group names are legal
    // NFA-subset syntax `compileSafePattern` does not check, so only the
    // standalone `new RegExp` compile can refuse them.
    for (const pattern of ['(?<n>a)(?<n>b)']) {
      expectInvalid(field(pattern));
    }
    for (const pattern of [5, null, {}, [], undefined, /a/]) {
      expectInvalid(field(pattern));
    }
    expectInvalid(field('a'.repeat(MAX_PATTERN_LENGTH + 1)));
    expect(field('a'.repeat(MAX_PATTERN_LENGTH))()).toBeDefined();

    const codec = make(objectOf({ a: { kind: 'string', pattern: 'a|b' } }));
    expect(codec.decode({ a: 'a' }).ok).toBe(true);
    expect(codec.decode({ a: 'b' }).ok).toBe(true);
    expectRefusal(codec.decode({ a: 'ab' }), 'pattern-mismatch', 'a');
    expectRefusal(codec.decode({ a: 'xa' }), 'pattern-mismatch', 'a');
    expectRefusal(codec.decode({ a: 'a\n' }), 'pattern-mismatch', 'a');
  });

  it('refuses pathological patterns on long non-matching inputs with linear character reads', { timeout: 5_000 }, () => {
    // 5_000 ms above is only a hang guard; bounded time is proven by the
    // character-read count, never by wall-clock time.
    const input = 'a'.repeat(16_383) + '!'; // Non-matching for every pattern below.
    for (const pattern of ['(a|a?)+$', '([a-z]+)*$', 'a*a*a*a*a*b']) {
      const codec = make(objectOf({ a: { kind: 'string', pattern } }));
      let charCodeAtCalls = 0;
      const originalCharCodeAt = String.prototype.charCodeAt;
      const spy = vi.spyOn(String.prototype, 'charCodeAt').mockImplementation(function (this: string, index: number) {
        charCodeAtCalls += 1;
        return originalCharCodeAt.call(this, index);
      });
      try {
        charCodeAtCalls = 0;
        expectRefusal(codec.decode({ a: input }), 'pattern-mismatch', 'a');
        expect(charCodeAtCalls).toBeLessThanOrEqual(input.length);
      } finally {
        spy.mockRestore();
      }
    }
  });

  it('agrees with the native engine on supported patterns', () => {
    const patterns = [
      '[a-z]+', '[^a-z]', 'a|b', '(a|ab)(c|bcd)(d*)', '(?:ab)*c?', 'a{2,3}', 'a{2,}b', 'x{0}y',
      '^a$', 'a^b', '.', '.*', '[\\d_]+', '\\w+\\s?\\W', '[]', '[^]', '[a\\-z]', '[\\]x]', '\\.\\*',
      '(?<n>a)b', '(a)(b)?', '()', 'a{', 'a{,2}', '[\\x41-\\x43]', '\\u0041+', '\\n|\\t', '',
    ];
    const inputs = [
      '', 'a', 'b', 'ab', 'abc', 'aab', 'aaa', 'aaaa', 'abcd', 'abcdd', 'c', 'cc', 'y', 'xy', 'x',
      'A', 'ABC', '_', '1a', ' ', 'a b', 'a!', '\n', '\t', '.*', ']', '-', 'a{', 'a{,2}', 'a{,2}b',
      'ab\n', 'zz9',
    ];
    for (const pattern of patterns) {
      const codec = make(objectOf({ a: { kind: 'string', pattern } }));
      const native = new RegExp('^(?:' + pattern + ')$');
      for (const input of inputs) {
        expect(codec.decode({ a: input }).ok, `${pattern} on ${JSON.stringify(input)}`)
          .toBe(native.test(input));
      }
    }
  });

  it('refuses patterns outside the bounded subset instead of matching them natively', () => {
    const field = (pattern: string) => (): unknown =>
      make(objectOf({ a: { kind: 'string', pattern } }));
    for (const pattern of [
      'a(?=b)b',
      '(?=a)(a+)+$',
      '(a)\\1',
      '(a)\\2',
      '[\\1]',
      '(?<n>a)\\k<n>',
      'a\\b',
      'a{1001}',
      '(?!a)b',
    ]) {
      expectInvalid(field(pattern));
    }
    expect(field('(a)')()).toBeDefined();
    expect(field('a\\0b')()).toBeDefined();
  });

  it('returns hostile on decode when env is a revoked Proxy or descriptor lookup throws, and rejects null env at creation', () => {
    const { proxy, revoke } = Proxy.revocable({ isProxy: types.isProxy }, {});
    const codec = make(objectOf({}), 'test.schema', proxy);
    expect(codec.decode({}).ok).toBe(true);
    revoke();
    expectRefusal(codec.decode({}), 'hostile', null);
    expectRefusal(codec.decode(5), 'hostile', null);

    let armed = false;
    const trapEnv = new Proxy({ isProxy: types.isProxy }, {
      getOwnPropertyDescriptor(target, key) {
        if (armed) {
          throw new Error('descriptor trap');
        }
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    const trapped = make(objectOf({}), 'test.schema', trapEnv);
    expect(trapped.decode({}).ok).toBe(true);
    armed = true;
    expectRefusal(trapped.decode({}), 'hostile', null);

    const detectorThrows = { isProxy: types.isProxy };
    const hostile = make(objectOf({}), 'test.schema', detectorThrows);
    detectorThrows.isProxy = () => {
      throw new Error('detector failure');
    };
    expectRefusal(hostile.decode({}), 'detector-threw', null);

    expectInvalid(() => make(objectOf({}), 'test.schema', null as unknown as CodecEnv));
  });

  it('returns detector-threw when env.isProxy is not a function on primitive input', () => {
    const mutable: { isProxy: unknown } = { isProxy: types.isProxy };
    const codec = make(objectOf({}), 'test.schema', mutable as CodecEnv);
    expect(codec.decode(5).ok).toBe(false);

    mutable.isProxy = 'not a function';
    expectRefusal(codec.decode(5), 'detector-threw', null);
    expectRefusal(codec.decode({}), 'detector-threw', null);

    let getterCalls = 0;
    Object.defineProperty(mutable, 'isProxy', {
      configurable: true,
      enumerable: true,
      get() {
        getterCalls += 1;
        return types.isProxy;
      },
    });
    expectRefusal(codec.decode(5), 'detector-threw', null);
    expect(getterCalls).toBe(0);

    Object.defineProperty(mutable, 'isProxy', { configurable: true, enumerable: true, value: undefined });
    expectRefusal(codec.decode('text'), 'detector-threw', null);
  });

  it('forwards snapshotPlainData refusals with path null', () => {
    const codec = make(objectOf({ a: { kind: 'array', items: { kind: 'string' } } }));
    class Instance {
      a = 1;
    }
    const cycle: Record<string, unknown> = {};
    cycle['self'] = cycle;
    const accessor = Object.defineProperty({}, 'a', { enumerable: true, get: () => [] });
    const cases: Array<[string, unknown]> = [
      ['proxy', new Proxy({ a: [] }, {})],
      ['accessor', accessor],
      ['cycle', cycle],
      ['not-plain', new Instance()],
      ['unsupported-type', undefined],
      ['unsupported-type', () => 1],
      ['unsupported-type', 5n],
      ['non-finite-number', { a: [], n: Number.NaN }],
      ['non-finite-number', Infinity],
      ['negative-zero', { a: [], n: -0 }],
      ['symbol-key', { a: [], [Symbol('s')]: 1 }],
      // eslint-disable-next-line no-sparse-arrays -- a hole is the hostile shape under test
      ['sparse-array', { a: ['x', , 'y'] }],
      ['too-long', { a: ['x'.repeat(16_385)] }],
    ];
    for (const [reason, input] of cases) {
      expectRefusal(codec.decode(input), reason, null);
    }
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    expectRefusal(codec.decode(revoked.proxy), 'proxy', null);
  });

  it('refuses reserved keys before unknown keys with parent path', () => {
    const codec = make(objectOf({ a: { kind: 'boolean' }, nested: objectOf({ b: { kind: 'boolean' } }) }));
    const parsed = (text: string): unknown => JSON.parse(text) as unknown;

    for (const key of ['__proto__', 'constructor', 'prototype']) {
      expectRefusal(codec.decode(parsed(`{"a":true,"nested":{"b":true},"${key}":1}`)), 'reserved-key', null);
      expectRefusal(codec.decode(parsed(`{"a":true,"nested":{"b":true,"${key}":1}}`)), 'reserved-key', 'nested');
      expectRefusal(
        codec.decode(parsed(`{"extra":1,"a":true,"nested":{"b":true},"${key}":1}`)),
        'reserved-key',
        null,
      );
    }
    expectRefusal(codec.decode({ a: true, nested: { b: true }, extra: 1 }), 'unknown-key', null);
    expectRefusal(codec.decode({ a: true, nested: { b: true, extra: 1 } }), 'unknown-key', 'nested');
    expectRefusal(codec.decode({ a: true, nested: { b: true }, toString: 1 }), 'unknown-key', null);
    expectRefusal(codec.decode({ a: true, nested: { b: true }, hasOwnProperty: 1 }), 'unknown-key', null);
    expectRefusal(codec.decode({ extra: 1 }), 'unknown-key', null);

    const itemCodec = make({ kind: 'array', items: objectOf({ a: { kind: 'boolean' } }) });
    expectRefusal(itemCodec.decode([{ a: true }, { a: true, extra: 1 }]), 'unknown-key', '[1]');
  });

  it('refuses missing required fields at the field path', () => {
    const codec = make(
      objectOf({
        a: { kind: 'boolean' },
        nested: objectOf({ b: { kind: 'boolean' }, c: { optional: { kind: 'boolean' } } }),
        list: { kind: 'array', items: objectOf({ d: { kind: 'boolean' } }) },
      }),
    );
    expectRefusal(codec.decode({ nested: { b: true }, list: [] }), 'missing-key', 'a');
    expectRefusal(codec.decode({ a: true, nested: {}, list: [] }), 'missing-key', 'nested.b');
    expectRefusal(codec.decode({ a: true, nested: { b: true } }), 'missing-key', 'list');
    expectRefusal(codec.decode({ a: true, nested: { b: true }, list: [{}] }), 'missing-key', 'list[0].d');
    expect(codec.decode({ a: true, nested: { b: true }, list: [] }).ok).toBe(true);
    expectRefusal(codec.decode({}), 'missing-key', 'a');
  });

  it('refuses wrong types, nulls, unsafe integers, and literal mismatches', () => {
    const codec = make(FULL_SCHEMA);
    const withField = (field: string, value: unknown): unknown => ({ ...validInput(), [field]: value });

    expectRefusal(codec.decode(withField('name', 5)), 'wrong-type', 'name');
    expectRefusal(codec.decode(withField('name', null)), 'wrong-type', 'name');
    expectRefusal(codec.decode(withField('count', '3')), 'wrong-type', 'count');
    expectRefusal(codec.decode(withField('count', null)), 'wrong-type', 'count');
    expectRefusal(codec.decode(withField('count', 1.5)), 'wrong-type', 'count');
    expectRefusal(codec.decode(withField('count', 2 ** 53)), 'wrong-type', 'count');
    expectRefusal(codec.decode(withField('ratio', '0.5')), 'wrong-type', 'ratio');
    expectRefusal(codec.decode(withField('active', 'true')), 'wrong-type', 'active');
    expectRefusal(codec.decode(withField('active', null)), 'wrong-type', 'active');
    expectRefusal(codec.decode(withField('mode', 'slow')), 'wrong-type', 'mode');
    expectRefusal(codec.decode(withField('mode', null)), 'wrong-type', 'mode');
    expectRefusal(codec.decode(withField('color', 3)), 'wrong-type', 'color');
    expectRefusal(codec.decode(withField('tags', 'a')), 'wrong-type', 'tags');
    expectRefusal(codec.decode(withField('tags', { 0: 'a' })), 'wrong-type', 'tags');
    expectRefusal(codec.decode(withField('tags', [1])), 'wrong-type', 'tags[0]');
    expectRefusal(codec.decode(withField('tags', ['a', null])), 'wrong-type', 'tags[1]');
    expectRefusal(codec.decode(withField('nested', null)), 'wrong-type', 'nested');
    expectRefusal(codec.decode(withField('nested', [])), 'wrong-type', 'nested');
    expectRefusal(codec.decode(withField('nested', { x: 1.5 })), 'wrong-type', 'nested.x');

    for (const root of [null, 5, 'text', true, [], [validInput()]]) {
      expectRefusal(codec.decode(root), 'wrong-type', null);
    }
    const arrayCodec = make({ kind: 'array', items: { kind: 'integer' } });
    for (const root of [null, 5, {}, { 0: 1 }]) {
      expectRefusal(arrayCodec.decode(root), 'wrong-type', null);
    }
    expectRefusal(arrayCodec.decode([1, 'x']), 'wrong-type', '[1]');

    const literals = make(
      objectOf({
        n: { kind: 'literal', value: 0 },
        z: { kind: 'literal', value: null },
        t: { kind: 'literal', value: true },
      }),
    );
    expect(literals.decode({ n: 0, z: null, t: true }).ok).toBe(true);
    expectRefusal(literals.decode({ n: 1, z: null, t: true }), 'wrong-type', 'n');
    expectRefusal(literals.decode({ n: 0, z: 0, t: true }), 'wrong-type', 'z');
    expectRefusal(literals.decode({ n: 0, z: null, t: 'true' }), 'wrong-type', 't');
  });

  it('refuses out-of-bounds, pattern-mismatch, and not-in-enum values', () => {
    const codec = make(FULL_SCHEMA);
    const withField = (field: string, value: unknown): unknown => ({ ...validInput(), [field]: value });

    expectRefusal(codec.decode(withField('name', 'abcdef')), 'out-of-bounds', 'name');
    expectRefusal(codec.decode(withField('count', -1)), 'out-of-bounds', 'count');
    expectRefusal(codec.decode(withField('count', 11)), 'out-of-bounds', 'count');
    expectRefusal(codec.decode(withField('ratio', 1.5)), 'out-of-bounds', 'ratio');
    expectRefusal(codec.decode(withField('ratio', -0.5)), 'out-of-bounds', 'ratio');
    expectRefusal(codec.decode(withField('tags', ['a', 'b', 'c'])), 'out-of-bounds', 'tags');
    expectRefusal(codec.decode(withField('name', 'ABC')), 'pattern-mismatch', 'name');
    expectRefusal(codec.decode(withField('name', '')), 'pattern-mismatch', 'name');
    expectRefusal(codec.decode(withField('name', 'a1')), 'pattern-mismatch', 'name');
    expectRefusal(codec.decode(withField('color', 'blue')), 'not-in-enum', 'color');
    expectRefusal(codec.decode(withField('color', '')), 'not-in-enum', 'color');
    expectRefusal(codec.decode(withField('color', 'toString')), 'not-in-enum', 'color');

    expect(codec.decode(withField('count', 0)).ok).toBe(true);
    expect(codec.decode(withField('count', 10)).ok).toBe(true);
    expect(codec.decode(withField('name', 'abcde')).ok).toBe(true);
    expect(codec.decode(withField('tags', [])).ok).toBe(true);

    const defaults = make(objectOf({ s: { kind: 'string' }, list: { kind: 'array', items: { kind: 'boolean' } } }));
    expectRefusal(defaults.decode({ s: 'x'.repeat(16_384 + 1), list: [] }), 'too-long', null);
    expectRefusal(
      defaults.decode({ s: '', list: new Array<boolean>(1_025).fill(true) }),
      'too-many-items',
      null,
    );
  });

  it('infers the decoded Validated type from the schema and rejects undeclared type arguments at typecheck', () => {
    const codec = createCodec(
      'typed',
      {
        kind: 'object',
        exact: true,
        fields: {
          name: { kind: 'string' },
          age: { optional: { kind: 'integer' } },
          tags: { kind: 'array', items: { kind: 'enum', values: ['a', 'b'] } },
          flag: { kind: 'literal', value: true },
          inner: { kind: 'object', exact: true, fields: { ok: { kind: 'boolean' } } },
        },
      },
      env,
    );
    const input = { name: 'n', tags: ['a', 'b'], flag: true, inner: { ok: false } };
    const result = codec.decode(input);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const name: string = result.value.name;
    const age: number | undefined = result.value.age;
    const tag: 'a' | 'b' | undefined = result.value.tags[0];
    const flag: true = result.value.flag;
    const innerOk: boolean = result.value.inner.ok;
    expect([name, age, tag, flag, innerOk]).toEqual(['n', undefined, 'a', true, false]);

    const typeLevel = (decoded: Validated<{ a: string[]; b: { c: number } }>): void => {
      // @ts-expect-error decoded values are readonly
      decoded.b.c = 1;
      // @ts-expect-error decoded arrays are readonly
      decoded.a.push('x');
      // @ts-expect-error an undeclared field does not exist on the decoded type
      void decoded.missing;
      // @ts-expect-error an optional field may be undefined
      void (result.value.age satisfies number);
      // @ts-expect-error a plain object is not branded as Validated
      void ({ a: [], b: { c: 1 } } satisfies Validated<{ a: string[]; b: { c: number } }>);
    };
    expect(typeof typeLevel).toBe('function');

    // @ts-expect-error a non-object root type argument is rejected
    expectInvalid(() => createCodec<{ kind: 'string' }>('typed', { kind: 'string' }, env));
    // @ts-expect-error optional must wrap a schema, never true
    expectInvalid(() => createCodec('typed', { kind: 'object', exact: true, fields: { a: { optional: true } } }, env));
    // @ts-expect-error object schemas must declare exact true
    expectInvalid(() => createCodec('typed', { kind: 'object', exact: false, fields: {} }, env));
  });
});

describe('bounded-time pattern matching', () => {
  const field = (pattern: string) => (): unknown =>
    make(objectOf({ a: { kind: 'string', pattern } }));

  it('refuses pathological patterns on long non-matching inputs with linear character reads', () => {
    const input = 'a'.repeat(16_383) + '!';
    for (const pattern of ['(a|a?)+$', '([a-z]+)*$', 'a*a*a*a*a*b']) {
      const codec = make(objectOf({ a: { kind: 'string', pattern } }));
      const spy = vi.spyOn(String.prototype, 'charCodeAt');
      try {
        spy.mockClear();
        expectRefusal(codec.decode({ a: input }), 'pattern-mismatch', 'a');
        expect(spy.mock.calls.length).toBeLessThanOrEqual(input.length);
      } finally {
        spy.mockRestore();
      }
    }
  }, 5_000);

  it('refuses patterns exceeding group depth, NFA node, or repeat-bound limits', () => {
    for (const pattern of [
      '('.repeat(25) + 'a' + ')'.repeat(25),
      '(?:a{1000}){21}',
      'a{0,1001}',
    ]) {
      let thrown: unknown;
      try {
        field(pattern)();
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(InvalidCodecSchemaError);
      expect((thrown as InvalidCodecSchemaError).reason).toBe('pattern');
    }
  });
});

describe('adversarial corpus', () => {
  const CORPUS_SCHEMA = objectOf({ a: { kind: 'string', maxLength: 8 } });

  it('runAdversarialCorpus accepts a createCodec instance and CodecEnv at typecheck', () => {
    const codec = createCodec('corpus', CORPUS_SCHEMA as RootCodecSchema, env);
    const outcomes: readonly { id: string; refused: boolean }[] = runAdversarialCorpus(codec, env);
    expect(outcomes.every((outcome) => typeof outcome.id === 'string')).toBe(true);
  });

  it('decodes valid { a: "x" } with the corpus schema', () => {
    const codec = make(CORPUS_SCHEMA, 'corpus');
    expect(codec.decode({ a: 'x' })).toEqual({ ok: true, value: { a: 'x' } });
  });

  const EXPECTED_REASON: Record<string, DecodeRefusalReason> = {
    // Kernel-refused: snapshotPlainData refuses and decode forwards path null.
    proxy: 'proxy',
    'revoked-proxy': 'proxy',
    getter: 'accessor',
    setter: 'accessor',
    cycle: 'cycle',
    'symbol-key': 'symbol-key',
    'sparse-array': 'sparse-array',
    'over-deep': 'too-deep',
    'over-wide': 'too-many-keys',
    'over-long-string': 'too-long',
    'huge-array-length': 'too-many-items',
    nan: 'non-finite-number',
    infinity: 'non-finite-number',
    'negative-zero': 'negative-zero',
    'non-plain-prototype': 'not-plain',
    'class-instance': 'not-plain',
    'function-value': 'unsupported-type',
    // Kernel-accepted, codec-refused by the decoding layer.
    'proto-key': 'reserved-key',
    'constructor-key': 'reserved-key',
    'array-like': 'unknown-key',
  };

  it('covers every ADVERSARIAL_CORPUS entry id in EXPECTED_REASON', () => {
    expect(Object.keys(EXPECTED_REASON).sort()).toEqual(ADVERSARIAL_CORPUS.map((e) => e.id).sort());
  });

  it.each(ADVERSARIAL_CORPUS)('refuses corpus entry $id with its expected reason', (entry) => {
    const codec = make(CORPUS_SCHEMA, 'corpus');
    expect(codec.decode(entry.build())).toEqual({
      ok: false,
      reason: EXPECTED_REASON[entry.id],
      path: null,
    });
  });
});

describe('kernel-boundary snapshot forwarding', () => {
  const NESTED_SCHEMA = objectOf({
    a: objectOf({ b: { kind: 'array', items: { kind: 'string' } } }),
  });
  const plainCodec = make(NESTED_SCHEMA, 'nested');
  const arrayCodec = make({ kind: 'array', items: objectOf({ a: { kind: 'string' } }) }, 'array');
  const exactCodec = make(objectOf({ a: { kind: 'string' } }), 'exact');

  it('refuses a Proxy and a revoked Proxy with proxy and path null', () => {
    expectRefusal(plainCodec.decode(new Proxy({ a: { b: [] } }, {})), 'proxy', null);
    const revoked = Proxy.revocable({ a: { b: [] } }, {});
    revoked.revoke();
    expectRefusal(plainCodec.decode(revoked.proxy), 'proxy', null);
  });

  it('refuses a nested own getter at a.b[0] with accessor and path null without invoking it', () => {
    let reads = 0;
    const items: unknown[] = [];
    Object.defineProperty(items, 0, {
      enumerable: true,
      get() {
        reads += 1;
        return 'x';
      },
    });
    expectRefusal(plainCodec.decode({ a: { b: items } }), 'accessor', null);
    expect(reads).toBe(0);
  });

  it('refuses a nested non-enumerable property at a.b with not-enumerable and path null', () => {
    const inner: Record<string, unknown> = {};
    Object.defineProperty(inner, 'b', { value: 1, enumerable: false });
    expectRefusal(plainCodec.decode({ a: inner }), 'not-enumerable', null);
  });

  it('refuses a nested sparse array hole at a.b[0] with sparse-array and path null', () => {
    // eslint-disable-next-line no-sparse-arrays -- a hole is the hostile shape under test
    expectRefusal(plainCodec.decode({ a: { b: [, 'y', 'z'] } }), 'sparse-array', null);
  });

  it('refuses a nested arguments object at a.b with not-enumerable and path null', () => {
    function takeArguments(): unknown {
      // eslint-disable-next-line prefer-rest-params -- a mapped `arguments` object is the hostile shape under test
      return arguments;
    }
    expectRefusal(plainCodec.decode({ a: { b: takeArguments() } }), 'not-enumerable', null);
  });

  it('refuses a class instance new Box() with not-plain and path null', () => {
    class Box {
      value = 1;
    }
    expectRefusal(plainCodec.decode({ a: { b: [] }, box: new Box() }), 'not-plain', null);
  });

  it('refuses a typed array Uint8Array with not-plain and path null', () => {
    expectRefusal(plainCodec.decode({ a: { b: new Uint8Array([1, 2]) } }), 'not-plain', null);
  });

  it('refuses a plain array-like against an array schema with wrong-type', () => {
    expectRefusal(arrayCodec.decode({ 0: 'a', length: 1 }), 'wrong-type', null);
  });

  it('refuses a plain array-like against an exact object schema with unknown-key', () => {
    expectRefusal(exactCodec.decode({ 0: 'a', length: 1 }), 'unknown-key', null);
  });

  it('refuses a circular reference with cycle and path null', () => {
    const cycle: Record<string, unknown> = {};
    cycle['self'] = cycle;
    expectRefusal(plainCodec.decode(cycle), 'cycle', null);
  });

  it('refuses undefined, bigint, symbol, and function with unsupported-type and path null', () => {
    for (const input of [undefined, 1n, Symbol('s'), () => 1]) {
      expectRefusal(exactCodec.decode(input), 'unsupported-type', null);
    }
  });

  it('refuses NaN and Infinity with non-finite-number and path null', () => {
    for (const input of [Number.NaN, Number.POSITIVE_INFINITY]) {
      expectRefusal(exactCodec.decode(input), 'non-finite-number', null);
    }
  });

  it('refuses negative zero with negative-zero and path null', () => {
    expectRefusal(exactCodec.decode(-0), 'negative-zero', null);
  });

  it('refuses a symbol own key with symbol-key and path null', () => {
    expectRefusal(exactCodec.decode({ a: 'x', [Symbol('s')]: 1 }), 'symbol-key', null);
  });

  it('refuses an input deeper than DEFAULT_PLAIN_DATA_LIMITS.maxDepth with too-deep and path null', () => {
    let deep: Record<string, unknown> = {};
    for (let i = 0; i < DEFAULT_PLAIN_DATA_LIMITS.maxDepth + 1; i += 1) {
      deep = { child: deep };
    }
    expectRefusal(exactCodec.decode(deep), 'too-deep', null);
  });

  it('refuses an object with more than DEFAULT_PLAIN_DATA_LIMITS.maxKeys keys with too-many-keys and path null', () => {
    const wide: Record<string, unknown> = {};
    for (let i = 0; i <= DEFAULT_PLAIN_DATA_LIMITS.maxKeys; i += 1) {
      wide[`k${i}`] = i;
    }
    expectRefusal(exactCodec.decode(wide), 'too-many-keys', null);
  });

  it('refuses an input exceeding DEFAULT_PLAIN_DATA_LIMITS.maxNodes with too-many-nodes and path null', () => {
    const branch = (depth: number): unknown =>
      depth === 0 ? { leaf: true } : { l: branch(depth - 1), r: branch(depth - 1) };
    expectRefusal(exactCodec.decode(branch(12)), 'too-many-nodes', null);
  });

  it('refuses an enormous array length with too-many-items and path null', () => {
    expectRefusal(arrayCodec.decode(new Array(1_000_000)), 'too-many-items', null);
  });

  it('refuses an over-long string with too-long and path null', () => {
    expectRefusal(exactCodec.decode('x'.repeat(DEFAULT_PLAIN_DATA_LIMITS.maxStringLength + 1)), 'too-long', null);
  });
});
