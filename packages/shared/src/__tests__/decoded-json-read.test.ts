import { readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import { createCodec } from '../codec.js';
import type { Codec, CodecFields } from '../codec.js';
import { decodeJsonDocument, DEFAULT_MAX_JSON_BYTES } from '../decoded-json-read.js';
import type { DecodeJsonDocumentOptions } from '../decoded-json-read.js';

const env = { isProxy: types.isProxy };
const objectSchema = <const F extends CodecFields>(fields: F) => ({ kind: 'object', exact: true, fields }) as const;

const stringCodec = createCodec('test.string', objectSchema({ v: { kind: 'string', maxLength: 16 } }), env);
const aCodec = createCodec('test.a', objectSchema({ a: { kind: 'string', maxLength: 16 } }), env);
const booleanCodec = createCodec('test.boolean', objectSchema({ v: { kind: 'boolean' } }), env);

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
const refusal = (reason: string, path: string | null = null) => ({ ok: false, reason, path });
const OK = { ok: true, value: { v: 'ok' } };

/** The single-field string decode, for inputs and options the types would not allow. */
const decode = (bytes: unknown, options?: unknown) =>
  decodeJsonDocument(bytes as string, stringCodec, options as DecodeJsonDocumentOptions | undefined);

describe('decodeJsonDocument input and options', () => {
  it('refuses null, undefined, primitives, plain objects, arrays, and array-like inputs with wrong-type', () => {
    for (const input of [null, undefined, 42, true, {}, [], { length: 1, 0: 65 }]) {
      expect(decode(input)).toEqual(refusal('wrong-type'));
    }
    expect(decode('{"v":"ok"}')).toEqual(OK);
  });

  it('refuses revoked object-target Proxy bytes and Proxy-wrapped Uint8Array with hostile without throwing', () => {
    const revoked = Proxy.revocable(new Uint8Array(1), {});
    revoked.revoke();
    expect(decode(revoked.proxy)).toEqual(refusal('hostile'));
    expect(decode(new Proxy(new Uint8Array(1), {}))).toEqual(refusal('hostile'));
    expect(decode(utf8('{"v":"ok"}'))).toEqual(OK);
  });

  it('refuses a Uint8Array with an own byteLength accessor exceeding maxBytes as too-large without running the getter', () => {
    let calls = 0;
    const bytes = utf8('{"v":"abcdefg"}');
    Object.defineProperty(bytes, 'byteLength', {
      get() {
        calls += 1;
        return 1;
      },
    });
    expect(decode(bytes, { maxBytes: 10 })).toEqual(refusal('too-large'));
    expect(calls).toBe(0);
    expect(decode(utf8('{"v":"ab"}'), { maxBytes: 10 })).toEqual({ ok: true, value: { v: 'ab' } });
  });

  it('refuses invalid options, unknown or symbol keys, non-Object prototypes, getter maxBytes without running getter, and out-of-range maxBytes with invalid-limits while accepting maxBytes undefined and DEFAULT_MAX_JSON_BYTES', () => {
    let getterCalls = 0;
    const invalid: unknown[] = [
      ...[0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '10', DEFAULT_MAX_JSON_BYTES + 1].map((maxBytes) => ({ maxBytes })),
      { [Symbol('k')]: 1 },
      Object.create({ maxBytes: 10 }),
      { maxBytes: 10, extra: 1 },
      null,
      [],
      {
        get maxBytes() {
          getterCalls += 1;
          return 10;
        },
      },
    ];
    for (const options of invalid) {
      expect(decode('{"v":"ok"}', options)).toEqual(refusal('invalid-limits'));
    }
    expect(getterCalls).toBe(0);
    expect(DEFAULT_MAX_JSON_BYTES).toBe(8 * 1024 * 1024);
    for (const options of [undefined, {}, { maxBytes: undefined }, { maxBytes: DEFAULT_MAX_JSON_BYTES }, Object.create(null)]) {
      expect(decode('{"v":"ok"}', options)).toEqual(OK);
    }
  });
});

describe('decodeJsonDocument size, encoding and syntax', () => {
  it('accepts inputs at exact maxBytes and refuses Uint8Array and multi-byte string inputs exceeding maxBytes with too-large before decoding', () => {
    expect(decode(utf8('{"v":"ab"}'), { maxBytes: 10 })).toEqual({ ok: true, value: { v: 'ab' } });
    expect(decode('{"v":"€€€€€"}', { maxBytes: 23 })).toEqual({ ok: true, value: { v: '€€€€€' } });
    expect(decode('{"v":"ok"}')).toEqual(OK);
    expect(decode(utf8('{"v":"abc"}'), { maxBytes: 10 })).toEqual(refusal('too-large'));
    expect(decode(`{"v":"${'€'.repeat(10)}"}`, { maxBytes: 20 })).toEqual(refusal('too-large'));
    expect(decode(new Uint8Array([0xff, 0xfe, 0x00, 0x00, 0x00]), { maxBytes: 4 })).toEqual(refusal('too-large'));
    expect(decode(`{"v":"${String.fromCharCode(0xd800)}${'a'.repeat(20)}"}`, { maxBytes: 10 })).toEqual(refusal('too-large'));
  });

  it('refuses malformed UTF-8, encoded surrogate, and overlong byte sequences with invalid-utf8', () => {
    for (const bytes of [
      [0xff, 0xfe],
      [0x22, 0xe2, 0x82, 0x22],
      [0x22, 0xed, 0xa0, 0x80, 0x22],
      [0x22, 0xc0, 0x80, 0x22],
      [0xef, 0xbb, 0xbf, 0xff],
    ]) {
      expect(decode(new Uint8Array(bytes))).toEqual(refusal('invalid-utf8'));
    }
    expect(decode(utf8('{"v":"€"}'))).toEqual({ ok: true, value: { v: '€' } });
  });

  it('refuses raw lone UTF-16 surrogates in string input with invalid-utf8 while accepting escaped lone surrogates', () => {
    for (const code of [0xd800, 0xdc00]) {
      expect(decodeJsonDocument(`{"a":"${String.fromCharCode(code)}"}`, aCodec)).toEqual(refusal('invalid-utf8'));
    }
    expect(decodeJsonDocument('{"a":"\\ud800"}', aCodec)).toEqual({ ok: true, value: { a: '\ud800' } });
  });

  it('refuses a string with both a leading BOM and a lone surrogate as invalid-utf8 before BOM check', () => {
    expect(decode(`\uFEFF${String.fromCharCode(0xd800)}`)).toEqual(refusal('invalid-utf8'));
    expect(decode('{"v":"ok"}')).toEqual(OK);
  });

  it('refuses an oversized string with a leading BOM as too-large before BOM check', () => {
    expect(decode(`\uFEFF${'a'.repeat(10)}`, { maxBytes: 10 })).toEqual(refusal('too-large'));
    expect(decode('{"v":"ok"}', { maxBytes: 10 })).toEqual(OK);
  });

  it('refuses leading BOM in both Uint8Array and string inputs with not-json', () => {
    expect(decode(new Uint8Array([0xef, 0xbb, 0xbf, 0x22, 0x6f, 0x6b, 0x22]))).toEqual(refusal('not-json'));
    expect(decode('\uFEFF"ok"')).toEqual(refusal('not-json'));
    expect(decode('\uFEFF')).toEqual(refusal('not-json'));
    // A document the parser would otherwise accept once the mark is stripped.
    expect(decode(utf8('\uFEFF{"v":"ok"}'))).toEqual(refusal('not-json'));
    expect(decode('{"v":"ok"}')).toEqual(OK);
  });

  it('refuses empty and whitespace-only inputs with not-json', () => {
    const codec = createCodec('test.null', objectSchema({ v: { kind: 'literal', value: null } }), env);
    for (const input of ['', '   \n\t', new Uint8Array(0)]) {
      expect(decodeJsonDocument(input, codec)).toEqual(refusal('not-json'));
    }
    expect(decodeJsonDocument('{"v":null}', codec)).toEqual({ ok: true, value: { v: null } });
  });

  it('refuses malformed JSON and trailing garbage with not-json', () => {
    expect(decode('{')).toEqual(refusal('not-json'));
    expect(decode('{"v":"ok"} trailing')).toEqual(refusal('not-json'));
    expect(decode('{"v":"ok"}')).toEqual(OK);
  });
});

describe('decodeJsonDocument codec validation', () => {
  it('refuses __proto__, constructor, and prototype keys at root and nested paths with reserved-key', () => {
    const inner = objectSchema({ a: { optional: { kind: 'string', maxLength: 16 } } });
    const root = createCodec('test.optional', inner, env);
    const nested = createCodec('test.nested', objectSchema({ outer: inner }), env);
    for (const json of ['{"__proto__":{"x":1}}', '{"constructor":{}}', '{"prototype":{}}']) {
      expect(decodeJsonDocument(json, root)).toEqual(refusal('reserved-key'));
    }
    expect(decodeJsonDocument('{"outer":{"__proto__":1}}', nested)).toEqual(refusal('reserved-key', 'outer'));
    expect(decodeJsonDocument('{"a":"ok"}', root)).toEqual({ ok: true, value: { a: 'ok' } });
  });

  const forwards = (codec: Codec<unknown>, bad: string, good: string, reason: string, path: string | null): void => {
    expect(decodeJsonDocument(bad, codec)).toEqual(refusal(reason, path));
    expect(decodeJsonDocument(good, codec)).toEqual({ ok: true, value: JSON.parse(good) });
  };

  it("forwards codec wrong-type refusal with the codec's field path", () => {
    forwards(stringCodec, '{"v":5}', '{"v":"ok"}', 'wrong-type', 'v');
  });

  it("forwards codec missing-key refusal with the codec's field path", () => {
    forwards(aCodec, '{}', '{"a":"x"}', 'missing-key', 'a');
  });

  it('forwards codec unknown-key refusal with path null', () => {
    forwards(aCodec, '{"a":"x","b":1}', '{"a":"x"}', 'unknown-key', null);
  });

  it("forwards codec out-of-bounds refusal with the codec's field path", () => {
    const codec = createCodec('test.short', objectSchema({ v: { kind: 'string', maxLength: 3 } }), env);
    forwards(codec, '{"v":"abcd"}', '{"v":"abc"}', 'out-of-bounds', 'v');
  });

  it("forwards codec pattern-mismatch refusal with the codec's field path", () => {
    const codec = createCodec('test.pattern', objectSchema({ v: { kind: 'string', pattern: '^[a-z]+$' } }), env);
    forwards(codec, '{"v":"A1"}', '{"v":"abc"}', 'pattern-mismatch', 'v');
  });

  it("forwards codec not-in-enum refusal with the codec's field path", () => {
    const codec = createCodec('test.enum', objectSchema({ v: { kind: 'enum', values: ['x'] } }), env);
    forwards(codec, '{"v":"y"}', '{"v":"x"}', 'not-in-enum', 'v');
  });

  const refusesPlainData = (json: string, reason: string): void => {
    expect(decodeJsonDocument(json, booleanCodec)).toEqual(refusal(reason));
    expect(decodeJsonDocument('{"v":true}', booleanCodec)).toEqual({ ok: true, value: { v: true } });
  };

  it('forwards plain-data too-deep refusal for deeply nested valid JSON', () => {
    refusesPlainData(`${'['.repeat(20)}1${']'.repeat(20)}`, 'too-deep');
  });

  it('forwards plain-data too-many-nodes refusal for valid JSON exceeding node budget', () => {
    const wide = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`k${i}`, Array.from({ length: 41 }, () => 0)]));
    refusesPlainData(JSON.stringify(wide), 'too-many-nodes');
  });

  it('forwards plain-data non-finite-number refusal for 1e999', () => {
    refusesPlainData('1e999', 'non-finite-number');
  });

  it('forwards plain-data negative-zero refusal for -0', () => {
    refusesPlainData('-0', 'negative-zero');
  });

  it('refuses a codec whose decode throws or returns a non-boolean ok or malformed result with hostile', () => {
    const fake = (decodeResult: () => unknown) => ({ schemaId: 'fake', decode: decodeResult }) as unknown as Codec<unknown>;
    const results: (() => unknown)[] = [
      () => {
        throw new Error('boom');
      },
      () => undefined,
      () => null,
      () => ({ ok: 'yes', value: 1 }),
      () => ({ ok: true }),
      () => ({ ok: false, reason: 123, path: null }),
      () => ({ ok: false, reason: 'wrong-type', path: 5 }),
    ];
    for (const result of results) {
      expect(decodeJsonDocument('{"v":"ok"}', fake(result))).toEqual(refusal('hostile'));
    }
    expect(decode('{"v":"ok"}')).toEqual(OK);
  });

  it('decodes valid UTF-8 Uint8Array and string JSON documents into a frozen Validated value', () => {
    for (const input of ['{"a":"ok"}', utf8('{"a":"ok"}')]) {
      const result = decodeJsonDocument(input, aCodec);
      expect(result).toEqual({ ok: true, value: { a: 'ok' } });
      expect(result.ok && Object.isFrozen(result.value)).toBe(true);
    }
  });
});

describe('decodeJsonDocument duplicate keys', () => {
  it('keeps the last value of a duplicate key, at any depth', () => {
    expect(decode('{"v":"first","v":"last"}')).toEqual({ ok: true, value: { v: 'last' } });
    expect(decode(utf8('{"v":"first","v":"last"}'))).toEqual({ ok: true, value: { v: 'last' } });
    const nested = createCodec(
      'test.nested-string',
      objectSchema({ outer: objectSchema({ v: { kind: 'string', maxLength: 16 } }) }),
      env,
    );
    expect(decodeJsonDocument('{"outer":{"v":"first","v":"last"},"outer":{"v":"again","v":"final"}}', nested)).toEqual({
      ok: true,
      value: { outer: { v: 'final' } },
    });
  });

  it('refuses when the last value of a duplicate key is invalid', () => {
    expect(decode('{"v":"ok","v":5}')).toEqual(refusal('wrong-type', 'v'));
    expect(decode('{"v":5,"v":"ok"}')).toEqual(OK);
    expect(decode('{"v":"ok","v":"abcdefghijklmnopq"}')).toEqual(refusal('out-of-bounds', 'v'));
    let seen: unknown;
    const validator = {
      schemaId: 'test.validator',
      decode: (input: unknown) => {
        seen = input;
        return (input as { readonly v?: unknown }).v === 'ok'
          ? { ok: true, value: input }
          : { ok: false, reason: 'invalid-value', path: 'v' };
      },
    } as unknown as Codec<unknown>;
    expect(decodeJsonDocument('{"v":"ok","v":"bad"}', validator)).toEqual(refusal('invalid-value', 'v'));
    expect(seen).toEqual({ v: 'bad' });
  });
});

describe('decoded-json-read source', () => {
  it('decoded-json-read.ts contains no runtime specifier', () => {
    const names = [...new Set(builtinModules.map((module) => module.replace(/^node:/, '')))]
      .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .flatMap((name) => [name, `node:${name}`])
      .join('|');
    const name = `(?:${names})(?=['"/])`;
    const NODE_SPECIFIER_PATTERN = new RegExp(
      [
        `import\\s*[(\\s'"]*['"]${name}`,
        `import\\s+[^'"]*\\s+from\\s*['"]${name}`,
        `require\\s*\\(\\s*['"]${name}`,
        `export\\s+[^'"]*\\s+from\\s*['"]${name}`,
      ].join('|'),
    );
    const source = readFileSync(new URL('../decoded-json-read.ts', import.meta.url), 'utf8');
    expect(source.match(NODE_SPECIFIER_PATTERN)).toBeNull();
    expect(NODE_SPECIFIER_PATTERN.test("import 'node:util';")).toBe(true);
  });
});
