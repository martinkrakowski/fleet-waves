/**
 * Job protocol envelope tests. Every title states what its body asserts; each
 * refusal is checked against its exact `DecodeErrorCode`, and each accepting
 * case sits next to the refusing one that differs from it by a single fault.
 */

import { describe, expect, it } from 'vitest';
import {
  FrameDecoder,
  HOSTD_ERROR_CODES,
  decodeBytes,
  decodeHello,
  decodeRequest,
  decodeResponse,
  encodeBytes,
  encodeFrame,
} from '../index.js';

const request = () => ({ v: 1, id: 'r-1', epoch: 0, verb: 'ping', args: {} });
const okResponse = () => ({ v: 1, id: 'r-1', ok: true, result: { pong: true } });
const errorResponse = (code: unknown) => ({ v: 1, id: 'r-1', ok: false, error: { code } });
const hello = () => ({ hello: 'fleet-hostd', protocol: 1, agent: '1.2.3', verbs: ['ping', 'run'] });

function without(value: Record<string, unknown>, key: string): Record<string, unknown> {
  const copy = { ...value };
  delete copy[key];
  return copy;
}

function holey(items: unknown[], index: number): unknown[] {
  const copy = [...items];
  delete copy[index];
  return copy;
}

function refused(result: { ok: boolean; code?: string }, code: string): void {
  expect(result.ok).toBe(false);
  expect(result.code).toBe(code);
}

describe('decodeRequest', () => {
  it('accepts a well-formed request and returns its fields', () => {
    const result = decodeRequest({ ...request(), epoch: 7, args: { a: [1, 'x', null, { b: false }] } });
    expect(result).toEqual({
      ok: true,
      value: { v: 1, id: 'r-1', epoch: 7, verb: 'ping', args: { a: [1, 'x', null, { b: false }] } },
    });
  });

  it('returns a snapshot that later mutation of the input cannot change', () => {
    const shared = { n: 1 };
    const args = { list: [1, shared], again: shared, nested: { k: 'v' } };
    const result = decodeRequest({ ...request(), args });
    expect(result.ok).toBe(true);
    args.list.push(2);
    (args.nested as Record<string, unknown>).k = () => 1;
    (args as Record<string, unknown>).extra = () => 1;
    shared.n = 9;
    if (!result.ok) return;
    expect(result.value.args).toEqual({ list: [1, { n: 1 }], again: { n: 1 }, nested: { k: 'v' } });
    expect(result.value.args).not.toBe(args);
  });

  it('decodeRequest refuses a protocol version other than 1 with unsupported-version', () => {
    refused(decodeRequest({ ...request(), v: 2 }), 'unsupported-version');
    refused(decodeRequest({ ...request(), v: 0 }), 'unsupported-version');
    refused(decodeRequest({ ...request(), v: Number.NaN }), 'unsupported-version');
    refused(decodeRequest({ ...request(), v: 2, future: true }), 'unsupported-version');
    refused(decodeRequest({ ...request(), v: '1' }), 'invalid-field');
    refused(decodeResponse({ ...okResponse(), v: 2 }), 'unsupported-version');
    refused(decodeHello({ ...hello(), protocol: 2 }), 'unsupported-version');
    refused(decodeHello({ ...hello(), protocol: '1' }), 'invalid-field');
    expect(decodeRequest(request()).ok).toBe(true);
  });

  it('decodeRequest refuses a request with an unknown top-level key', () => {
    refused(decodeRequest({ ...request(), extra: 1 }), 'unknown-key');
    refused(decodeRequest({ ...request(), [Symbol('s')]: 1 }), 'unknown-key');
    refused(decodeResponse({ ...okResponse(), extra: 1 }), 'unknown-key');
    refused(decodeHello({ ...hello(), extra: 1 }), 'unknown-key');
    refused(decodeBytes({ bytes: 0, b64: '', extra: 1 }), 'unknown-key');
    expect(decodeRequest(request()).ok).toBe(true);
  });

  it('decodeRequest refuses an epoch that is not a non-negative safe integer', () => {
    for (const epoch of [1.5, -1, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, '0', null, undefined, 1n]) {
      refused(decodeRequest({ ...request(), epoch }), 'invalid-field');
    }
    refused(decodeRequest(without(request(), 'epoch')), 'invalid-field');
    for (const epoch of [0, 1, Number.MAX_SAFE_INTEGER]) {
      expect(decodeRequest({ ...request(), epoch }).ok).toBe(true);
    }
  });

  it('refuses wrong primitive types and missing required fields with invalid-field', () => {
    refused(decodeRequest({ ...request(), id: 5 }), 'invalid-field');
    refused(decodeRequest({ ...request(), verb: null }), 'invalid-field');
    refused(decodeRequest({ ...request(), args: null }), 'invalid-field');
    refused(decodeRequest({ ...request(), args: [] }), 'invalid-field');
    refused(decodeRequest({ ...request(), args: 'x' }), 'invalid-field');
    refused(decodeRequest(without(request(), 'v')), 'invalid-field');
    refused(decodeRequest(without(request(), 'args')), 'invalid-field');
    refused(decodeResponse({ ...okResponse(), ok: 'true' }), 'invalid-field');
    refused(decodeResponse({ ...okResponse(), id: 1 }), 'invalid-field');
    refused(decodeHello({ ...hello(), agent: 1 }), 'invalid-field');
    refused(decodeHello({ ...hello(), hello: 'other' }), 'invalid-field');
    refused(decodeHello({ hello: 'fleet-hostd', protocol: 1, agent: '1.0.0' }), 'invalid-field');
  });

  it('refuses null and undefined inputs with not-an-object', () => {
    for (const input of [null, undefined]) {
      refused(decodeRequest(input), 'not-an-object');
      refused(decodeResponse(input), 'not-an-object');
      refused(decodeHello(input), 'not-an-object');
      refused(decodeBytes(input), 'not-an-object');
    }
    for (const input of [[], 'x', 1, true, new Date(0), new Map(), new Uint8Array(2), () => 1]) {
      refused(decodeRequest(input), 'not-an-object');
    }
  });

  it('refuses array-like top-level objects with not-an-object', () => {
    refused(decodeRequest({ length: 2, 0: 'a', 1: 'b' }), 'not-an-object');
    refused(decodeHello({ length: 1, 0: 'a' }), 'not-an-object');
  });

  it('refuses an object whose prototype is a custom null-prototype object', () => {
    const inherited = Object.create(null) as Record<string, unknown>;
    inherited.escaped = 1;
    const forged = Object.assign(Object.create(inherited), request());
    expect((forged as { escaped?: unknown }).escaped).toBe(1);
    refused(decodeRequest(forged), 'not-an-object');
    refused(decodeResponse(Object.assign(Object.create(inherited), okResponse())), 'not-an-object');
    refused(decodeHello(Object.assign(Object.create(inherited), hello())), 'not-an-object');
    refused(decodeRequest({ ...request(), args: Object.assign(Object.create(inherited), { a: 1 }) }), 'invalid-field');
    expect(decodeRequest(Object.assign(Object.create(null), request())).ok).toBe(true);
  });

  it('refuses Proxy objects and throwing getters without invoking them', () => {
    const trap = () => {
      throw new Error('trap invoked');
    };
    const proxy = new Proxy(request(), { get: trap, has: trap, ownKeys: trap, getOwnPropertyDescriptor: trap });
    refused(decodeRequest(proxy), 'not-an-object');
    refused(decodeResponse(new Proxy(okResponse(), { ownKeys: trap })), 'not-an-object');
    refused(decodeHello(new Proxy(hello(), { ownKeys: trap })), 'not-an-object');
    refused(decodeBytes(new Proxy({ bytes: 0, b64: '' }, { ownKeys: trap })), 'not-an-object');

    let reads = 0;
    const getter = {
      ...request(),
      get id(): string {
        reads += 1;
        throw new Error('getter invoked');
      },
    };
    refused(decodeRequest(getter), 'invalid-field');
    expect(reads).toBe(0);

    const nestedGetter = { ...request(), args: { get a(): number { throw new Error('getter invoked'); } } };
    refused(decodeRequest(nestedGetter), 'invalid-field');
    refused(decodeRequest({ ...request(), args: new Proxy({}, { ownKeys: trap }) }), 'invalid-field');
    refused(decodeRequest({ ...request(), args: { inner: new Proxy({}, { ownKeys: trap }) } }), 'invalid-field');
    refused(decodeRequest({ ...request(), args: { inner: [new Proxy([], { ownKeys: trap })] } }), 'invalid-field');
    refused(decodeHello({ ...hello(), verbs: new Proxy(['ping'], { ownKeys: trap }) }), 'invalid-field');
  });

  it('refuses __proto__ key with unknown-key while allowing constructor and prototype', () => {
    const poisoned = JSON.parse('{"v":1,"id":"a","epoch":0,"verb":"x","args":{},"__proto__":{"polluted":1}}');
    refused(decodeRequest(poisoned), 'unknown-key');
    refused(decodeRequest(JSON.parse('{"v":1,"id":"a","epoch":0,"verb":"x","args":{"__proto__":{"p":1}}}')), 'unknown-key');
    refused(
      decodeRequest(JSON.parse('{"v":1,"id":"a","epoch":0,"verb":"x","args":{"a":[{"b":{"__proto__":1}}]}}')),
      'unknown-key',
    );
    refused(decodeResponse(JSON.parse('{"v":1,"id":"a","ok":true,"result":{"__proto__":null}}')), 'unknown-key');
    refused(decodeResponse(JSON.parse('{"v":1,"id":"a","ok":false,"error":{"code":"busy","__proto__":1}}')), 'unknown-key');
    refused(decodeHello(JSON.parse('{"hello":"fleet-hostd","protocol":1,"agent":"1","verbs":[],"__proto__":1}')), 'unknown-key');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    const allowed = decodeRequest(JSON.parse('{"v":1,"id":"a","epoch":0,"verb":"x","args":{"constructor":1,"prototype":{"constructor":2}}}'));
    expect(allowed.ok).toBe(true);
  });

  it('refuses nested arrays with a custom prototype and arrays with an own __proto__ key', () => {
    const inherited = Object.create(Array.prototype, { hidden: { value: 1 } }) as unknown[];
    const customProto = Object.setPrototypeOf([1], { inheritedData: 'x', __proto__: Array.prototype });
    const nullProto = Object.setPrototypeOf([1], null);
    for (const list of [inherited, customProto, nullProto]) {
      refused(decodeRequest({ ...request(), args: { list } }), 'invalid-field');
      refused(decodeRequest({ ...request(), args: { a: [{ list }] } }), 'invalid-field');
      refused(decodeHello({ ...hello(), verbs: list }), 'invalid-field');
    }
    expect(decodeRequest({ ...request(), args: { list: [1, [2]] } }).ok).toBe(true);

    const withOwnProto = [1, 2];
    Object.defineProperty(withOwnProto, '__proto__', { value: 1, enumerable: true, configurable: true, writable: true });
    refused(decodeRequest({ ...request(), args: { list: withOwnProto } }), 'unknown-key');
    refused(decodeRequest({ ...request(), args: { a: [[withOwnProto]] } }), 'unknown-key');
    refused(decodeHello({ ...hello(), verbs: withOwnProto }), 'unknown-key');
    const emptyWithOwnProto: unknown[] = [];
    Object.defineProperty(emptyWithOwnProto, '__proto__', { value: 1, enumerable: true, configurable: true, writable: true });
    refused(decodeRequest({ ...request(), args: { list: emptyWithOwnProto } }), 'unknown-key');
    refused(decodeRequest(JSON.parse('{"v":1,"id":"a","epoch":0,"verb":"x","args":{"list":[{"__proto__":1}]}}')), 'unknown-key');
  });

  it('accepts -0 and any id, verb and nesting depth without invented caps', () => {
    expect(decodeRequest({ ...request(), epoch: -0 }).ok).toBe(true);
    expect(decodeRequest({ ...request(), id: '', verb: '' }).ok).toBe(true);
    expect(decodeRequest({ ...request(), id: 'i'.repeat(100_000), verb: 'v'.repeat(100_000) }).ok).toBe(true);
    expect(decodeHello({ ...hello(), verbs: Array.from({ length: 50_000 }, (_, i) => `verb-${i}`) }).ok).toBe(true);
    let nested: unknown = 0;
    for (let i = 0; i < 100_000; i += 1) nested = [nested];
    expect(decodeRequest({ ...request(), args: { deep: nested } }).ok).toBe(true);
    const text = `{"v":1,"id":"a","epoch":0,"verb":"x","args":{"deep":${'['.repeat(200_000)}${']'.repeat(200_000)}}}`;
    expect(decodeRequest(JSON.parse(text)).ok).toBe(true);
  }, 30_000);

  it('refuses non-JSON values and cycles inside args with invalid-field', () => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    refused(decodeRequest({ ...request(), args: cycle }), 'invalid-field');
    const arrayCycle: unknown[] = [];
    arrayCycle.push(arrayCycle);
    refused(decodeRequest({ ...request(), args: { a: arrayCycle } }), 'invalid-field');
    for (const bad of [undefined, () => 1, Symbol('s'), 1n, Number.NaN, Number.POSITIVE_INFINITY, new Date(0), new Map()]) {
      refused(decodeRequest({ ...request(), args: { bad } }), 'invalid-field');
    }
    refused(decodeRequest({ ...request(), args: { list: holey([1, 2, 3], 1) } }), 'invalid-field');
    const withProperty = Object.assign([1, 2], { extra: true });
    refused(decodeRequest({ ...request(), args: { list: withProperty } }), 'invalid-field');
    refused(decodeRequest({ ...request(), args: { list: new Array(2 ** 32 - 1) } }), 'invalid-field');
    refused(decodeRequest({ ...request(), args: { [Symbol('s')]: 1 } }), 'invalid-field');
    const shared = { n: 1 };
    expect(decodeRequest({ ...request(), args: { a: shared, b: shared, c: [shared, shared] } }).ok).toBe(true);
  });
});

describe('decodeResponse', () => {
  it('accepts an ok response and an error response', () => {
    expect(decodeResponse(okResponse())).toEqual({ ok: true, value: okResponse() });
    expect(decodeResponse(errorResponse('busy'))).toEqual({ ok: true, value: errorResponse('busy') });
  });

  it('decodeResponse accepts only a closed-set error code', () => {
    expect(HOSTD_ERROR_CODES).toEqual([
      'unknown-verb',
      'unsupported-version',
      'invalid-args',
      'path-refused',
      'not-registered',
      'stale-epoch',
      'busy',
      'internal',
    ]);
    for (const code of HOSTD_ERROR_CODES) {
      expect(decodeResponse(errorResponse(code))).toEqual({ ok: true, value: errorResponse(code) });
    }
    for (const code of ['', 'Busy', 'busy ', 'forbidden', 'constructor', 'toString', '__proto__']) {
      refused(decodeResponse(errorResponse(code)), 'unknown-error-code');
    }
    for (const code of [1, null, undefined, ['busy']]) {
      refused(decodeResponse(errorResponse(code)), 'invalid-field');
    }
  });

  it('refuses an error object with any key besides code', () => {
    refused(decodeResponse({ ...errorResponse('busy'), error: { code: 'busy', message: 'x' } }), 'unknown-key');
    refused(decodeResponse({ ...errorResponse('busy'), error: {} }), 'invalid-field');
    refused(decodeResponse({ ...errorResponse('busy'), error: null }), 'invalid-field');
    refused(decodeResponse({ ...errorResponse('busy'), error: 'busy' }), 'invalid-field');
    refused(decodeResponse({ ...errorResponse('busy'), error: [] }), 'invalid-field');
  });

  it('refuses a response that mixes result and error', () => {
    refused(decodeResponse({ ...okResponse(), error: { code: 'busy' } }), 'unknown-key');
    refused(decodeResponse({ ...errorResponse('busy'), result: {} }), 'unknown-key');
    refused(decodeResponse(without(okResponse(), 'result')), 'invalid-field');
    refused(decodeResponse(without(errorResponse('busy'), 'error')), 'invalid-field');
    refused(decodeResponse({ ...okResponse(), result: [] }), 'invalid-field');
    refused(decodeResponse({ ...okResponse(), result: null }), 'invalid-field');
  });
});

describe('decodeHello', () => {
  it('refuses a revoked Proxy as verbs without throwing', () => {
    const revocable = Proxy.revocable([], {});
    revocable.revoke();
    let result: ReturnType<typeof decodeHello> | undefined;
    expect(() => {
      result = decodeHello({ ...hello(), verbs: revocable.proxy });
    }).not.toThrow();
    expect(result?.ok).toBe(false);
  });

  it('accepts a hello and returns a fresh verbs array', () => {
    const input = hello();
    const result = decodeHello(input);
    expect(result).toEqual({ ok: true, value: hello() });
    if (result.ok) expect(result.value.verbs).not.toBe(input.verbs);
    expect(decodeHello({ ...hello(), verbs: [] }).ok).toBe(true);
  });

  it('decodeHello refuses non-array verbs and array holes with invalid-field', () => {
    for (const verbs of [1, 'ping', { 0: 'ping' }, null, undefined, true]) {
      refused(decodeHello({ ...hello(), verbs }), 'invalid-field');
    }
    refused(decodeHello({ ...hello(), verbs: holey(['ping', 'x', 'run'], 1) }), 'invalid-field');
    refused(decodeHello({ ...hello(), verbs: new Array(2 ** 32 - 1) }), 'invalid-field');
    refused(decodeHello({ ...hello(), verbs: ['ping', 1] }), 'invalid-field');
    refused(decodeHello({ ...hello(), verbs: ['ping', null] }), 'invalid-field');
  });

  it('decodeHello refuses array-like verbs with invalid-field', () => {
    refused(decodeHello({ ...hello(), verbs: { length: 2, 0: 'a', 1: 'b' } }), 'invalid-field');
    refused(decodeHello({ ...hello(), verbs: new Set(['a']) }), 'invalid-field');
    refused(decodeHello({ ...hello(), verbs: new Uint8Array(2) }), 'invalid-field');
  });
});

describe('bytes payload', () => {
  it('decodeBytes accepts a canonical payload and round-trips arbitrary bytes', () => {
    expect(decodeBytes({ bytes: 0, b64: '' })).toEqual({ ok: true, value: new Uint8Array(0) });
    expect(decodeBytes({ bytes: 1, b64: 'AA==' })).toEqual({ ok: true, value: new Uint8Array([0]) });
    expect(decodeBytes({ bytes: 2, b64: 'AAA=' })).toEqual({ ok: true, value: new Uint8Array([0, 0]) });
    expect(decodeBytes({ bytes: 3, b64: 'AAAA' })).toEqual({ ok: true, value: new Uint8Array([0, 0, 0]) });
    const all = Uint8Array.from({ length: 256 }, (_, i) => i);
    for (const size of [0, 1, 2, 3, 4, 255, 256]) {
      const data = all.subarray(0, size);
      expect(decodeBytes(encodeBytes(data))).toEqual({ ok: true, value: new Uint8Array(data) });
    }
    expect(encodeBytes(new Uint8Array([104, 105]))).toEqual({ bytes: 2, b64: 'aGk=' });
  });

  it('decodeBytes refuses a payload whose decoded length differs from its declared count', () => {
    refused(decodeBytes({ bytes: 3, b64: 'AAA=' }), 'bytes-mismatch');
    refused(decodeBytes({ bytes: 1, b64: 'AAA=' }), 'bytes-mismatch');
    refused(decodeBytes({ bytes: 0, b64: 'AAAA' }), 'bytes-mismatch');
    refused(decodeBytes({ bytes: 4, b64: '' }), 'bytes-mismatch');
    refused(decodeBytes({ bytes: Number.MAX_SAFE_INTEGER, b64: 'AAAA' }), 'bytes-mismatch');
    refused(decodeBytes({ bytes: 2 ** 53, b64: '' }), 'bytes-mismatch');
    expect(decodeBytes({ bytes: 2, b64: 'AAA=' }).ok).toBe(true);
  });

  it('decodeBytes refuses fractional, negative and non-safe-integer counts and unpadded or malformed base64', () => {
    refused(decodeBytes({ bytes: 2.25, b64: 'AAA' }), 'bytes-mismatch');
    refused(decodeBytes({ bytes: 2, b64: 'AAA' }), 'bytes-mismatch');
    refused(decodeBytes({ bytes: 2.25, b64: 'AAA=' }), 'bytes-mismatch');
    refused(decodeBytes({ bytes: 1.5, b64: 'AA==' }), 'bytes-mismatch');
    for (const bytes of [-1, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
      refused(decodeBytes({ bytes, b64: '' }), 'bytes-mismatch');
    }
    for (const b64 of ['AA', 'AAA', 'A', 'AAAAA', 'A===', '====', 'AA=A', 'AA==AAAA', 'AAA*', 'AA A', 'AAA\n', '_-__', 'AA==\n']) {
      refused(decodeBytes({ bytes: 3, b64 }), 'bytes-mismatch');
    }
    // Characters a lenient decoder skips or maps, with a matching decoded length.
    refused(decodeBytes({ bytes: 2, b64: 'AA*A' }), 'bytes-mismatch');
    refused(decodeBytes({ bytes: 3, b64: '-_-_' }), 'bytes-mismatch');
    refused(decodeBytes({ bytes: 3, b64: 'AA\nA' }), 'bytes-mismatch');
    refused(decodeBytes({ bytes: 3, b64: 'AAA=AAAA' }), 'bytes-mismatch');
    // Non-zero trailing bits decode to the right length but are not canonical.
    refused(decodeBytes({ bytes: 1, b64: 'AB==' }), 'bytes-mismatch');
    refused(decodeBytes({ bytes: 2, b64: 'AAB=' }), 'bytes-mismatch');
    expect(decodeBytes({ bytes: 1, b64: 'AA==' }).ok).toBe(true);
  });

  it('decodeBytes refuses wrong field types with invalid-field', () => {
    refused(decodeBytes({ bytes: '2', b64: 'AAA=' }), 'invalid-field');
    refused(decodeBytes({ bytes: 2, b64: 5 }), 'invalid-field');
    refused(decodeBytes({ bytes: 2 }), 'invalid-field');
    refused(decodeBytes({ b64: 'AAA=' }), 'invalid-field');
    refused(decodeBytes({ bytes: null, b64: null }), 'invalid-field');
  });
});

describe('encode and decode', () => {
  function roundTrip(frame: unknown): Record<string, unknown> {
    const decoder = new FrameDecoder();
    const out = decoder.push(encodeFrame(frame));
    expect(out.error).toBeUndefined();
    expect(out.frames).toHaveLength(1);
    return out.frames[0];
  }

  it('encode then decode round-trips every envelope shape', () => {
    const req = { v: 1, id: 'r-9', epoch: 12, verb: 'run', args: { path: 'a/b', n: [1, 2, { c: null }], ünï: 'çödé ✓' } };
    expect(decodeRequest(roundTrip(req))).toEqual({ ok: true, value: req });

    const okRes = { v: 1, id: 'r-9', ok: true, result: { items: [], nested: { x: 1.5 } } };
    expect(decodeResponse(roundTrip(okRes))).toEqual({ ok: true, value: okRes });

    for (const code of HOSTD_ERROR_CODES) {
      const errRes = { v: 1, id: 'r-9', ok: false, error: { code } };
      expect(decodeResponse(roundTrip(errRes))).toEqual({ ok: true, value: errRes });
    }

    const greeting = { hello: 'fleet-hostd', protocol: 1, agent: '0.1.0', verbs: ['ping', 'run', 'ünï'] };
    expect(decodeHello(roundTrip(greeting))).toEqual({ ok: true, value: greeting });

    const data = Uint8Array.from({ length: 1000 }, (_, i) => (i * 7) % 256);
    const carrier = { v: 1, id: 'r-9', ok: true, result: { data: encodeBytes(data) } };
    const received = decodeResponse(roundTrip(carrier));
    expect(received.ok).toBe(true);
    if (!received.ok) throw new Error('response did not decode');
    expect(received.value.ok).toBe(true);
    if (!received.value.ok) throw new Error('response was not ok');
    expect(decodeBytes(received.value.result.data)).toEqual({ ok: true, value: data });
  });
});
