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

const request = { v: 1, id: 'r1', epoch: 0, verb: 'ping', args: {} };
const okResponse = { v: 1, id: 'r1', ok: true, result: { pong: true } };
const errorResponse = { v: 1, id: 'r1', ok: false, error: { code: 'busy' } };
const hello = { hello: 'fleet-hostd', protocol: 1, agent: '0.1.0', verbs: ['ping', 'run'] };

function without(value: object, key: string): object {
  return Object.fromEntries(Object.entries(value).filter(([name]) => name !== key));
}

function sparse(...entries: [number, string][]): string[] {
  const out: string[] = [];
  for (const [index, value] of entries) out[index] = value;
  return out;
}

function refused(result: { ok: boolean; code?: string }, code: string): void {
  expect(result).toEqual({ ok: false, code });
}

describe('decodeRequest', () => {
  it('accepts a well-formed request', () => {
    expect(decodeRequest(request)).toEqual({ ok: true, value: request });
    expect(decodeRequest({ ...request, epoch: 9_007_199_254_740_991 }).ok).toBe(true);
  });

  it('decodeRequest refuses a protocol version other than 1 with unsupported-version', () => {
    refused(decodeRequest({ ...request, v: 2 }), 'unsupported-version');
    refused(decodeRequest({ ...request, v: 0 }), 'unsupported-version');
    refused(decodeRequest({ ...request, v: Number.NaN }), 'unsupported-version');
    refused(decodeRequest({ ...request, v: '1' }), 'invalid-field');
    const withoutVersion = without(request, 'v');
    refused(decodeRequest(withoutVersion), 'invalid-field');
  });

  it('decodeRequest refuses a request with an unknown top-level key', () => {
    refused(decodeRequest({ ...request, extra: 1 }), 'unknown-key');
    refused(decodeRequest({ ...request, [Symbol('s')]: 1 }), 'unknown-key');
    refused(decodeRequest(JSON.parse('{"v":1,"id":"a","epoch":0,"verb":"x","args":{},"__proto__":{}}')), 'unknown-key');
  });

  it('decodeRequest refuses an epoch that is not a non-negative safe integer', () => {
    for (const epoch of [1.5, -1, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, '0', null, undefined]) {
      refused(decodeRequest({ ...request, epoch }), 'invalid-field');
    }
    const withoutEpoch = without(request, 'epoch');
    refused(decodeRequest(withoutEpoch), 'invalid-field');
    expect(decodeRequest({ ...request, epoch: 0 }).ok).toBe(true);
    expect(decodeRequest({ ...request, epoch: 7 }).ok).toBe(true);
  });

  it('refuses wrong primitive types and missing fields with invalid-field', () => {
    refused(decodeRequest({ ...request, id: 1 }), 'invalid-field');
    refused(decodeRequest({ ...request, verb: null }), 'invalid-field');
    refused(decodeRequest({ ...request, args: null }), 'invalid-field');
    refused(decodeRequest({ ...request, args: [] }), 'invalid-field');
    refused(decodeRequest({ ...request, args: 'x' }), 'invalid-field');
    const withoutArgs = without(request, 'args');
    refused(decodeRequest(withoutArgs), 'invalid-field');
  });

  it('refuses null and undefined inputs with not-an-object', () => {
    for (const decode of [decodeRequest, decodeResponse, decodeHello, decodeBytes]) {
      refused(decode(null), 'not-an-object');
      refused(decode(undefined), 'not-an-object');
      refused(decode([]), 'not-an-object');
      refused(decode('x'), 'not-an-object');
      refused(decode(1), 'not-an-object');
      refused(decode(true), 'not-an-object');
    }
  });

  it('refuses non-plain and array-like top-level values with not-an-object', () => {
    refused(decodeRequest(new Map()), 'not-an-object');
    refused(decodeRequest(new Uint8Array(2)), 'not-an-object');
    refused(decodeRequest(new (class Custom {})()), 'not-an-object');
    refused(decodeRequest({ length: 2, 0: 'a', 1: 'b' }), 'not-an-object');
    refused(decodeHello({ length: 0 }), 'not-an-object');
    refused(decodeRequest({ length: 2, 0: 'a' }), 'not-an-object');
    refused(decodeRequest({ length: 2, extra: 'a' }), 'unknown-key');
  });

  it('refuses Proxy objects and throwing getters without invoking them', () => {
    let touched = 0;
    const trap = (): never => {
      touched += 1;
      throw new Error('trap');
    };
    const proxy = new Proxy(request, { get: trap, getOwnPropertyDescriptor: trap, ownKeys: trap, getPrototypeOf: trap, has: trap });
    refused(decodeRequest(proxy), 'not-an-object');
    refused(decodeResponse(proxy), 'not-an-object');
    refused(decodeHello(proxy), 'not-an-object');
    refused(decodeBytes(proxy), 'not-an-object');
    refused(decodeRequest({ ...request, args: proxy }), 'invalid-field');
    refused(decodeRequest({ ...request, args: { nested: [proxy] } }), 'invalid-field');

    const getter = (name: string, base: object): object =>
      Object.defineProperty({ ...base }, name, {
        enumerable: true,
        get: trap,
      });
    refused(decodeRequest(getter('id', request)), 'invalid-field');
    refused(decodeRequest(getter('v', request)), 'invalid-field');
    refused(decodeRequest(getter('args', request)), 'invalid-field');
    refused(decodeRequest(getter('surprise', request)), 'unknown-key');
    refused(decodeRequest({ ...request, args: getter('inner', {}) }), 'invalid-field');
    refused(decodeResponse(getter('result', okResponse)), 'invalid-field');
    refused(decodeHello(getter('agent', hello)), 'invalid-field');
    refused(decodeBytes(getter('b64', { bytes: 0, b64: '' })), 'invalid-field');
    expect(touched).toBe(0);
  });

  it('refuses __proto__ key with unknown-key while allowing constructor and prototype', () => {
    const polluted = (text: string): unknown => JSON.parse(text);
    refused(decodeRequest(polluted('{"v":1,"id":"a","epoch":0,"verb":"x","args":{"__proto__":{"polluted":true}}}')), 'unknown-key');
    refused(decodeRequest(polluted('{"v":1,"id":"a","epoch":0,"verb":"x","args":{"a":[{"b":{"__proto__":1}}]}}')), 'unknown-key');
    refused(decodeResponse(polluted('{"v":1,"id":"a","ok":true,"result":{"x":{"__proto__":{}}}}')), 'unknown-key');
    refused(decodeResponse(polluted('{"v":1,"id":"a","ok":false,"error":{"code":"busy","__proto__":{}}}')), 'unknown-key');
    refused(decodeHello(polluted('{"hello":"fleet-hostd","protocol":1,"agent":"1.0.0","verbs":[],"__proto__":{}}')), 'unknown-key');
    refused(decodeBytes(polluted('{"bytes":0,"b64":"","__proto__":{}}')), 'unknown-key');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    // An own `__proto__` key can also sit on a nested array itself, where only the dense-array shape
    // check would otherwise answer before the `__proto__` check runs.
    const arrayProto = [1, 2];
    Object.defineProperty(arrayProto, '__proto__', { value: { polluted: true }, enumerable: true, writable: true, configurable: true });
    refused(decodeRequest({ ...request, args: { a: arrayProto } }), 'unknown-key');
    refused(decodeResponse({ v: 1, id: 'r1', ok: true, result: { r: arrayProto } }), 'unknown-key');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    const allowed = decodeRequest(
      polluted('{"v":1,"id":"a","epoch":0,"verb":"x","args":{"constructor":{"prototype":1},"prototype":{"constructor":2}}}'),
    );
    expect(allowed.ok).toBe(true);
    expect(decodeRequest({ ...request, args: { '-0': -0, n: -0 } }).ok).toBe(true);
  });

  it('refuses non-JSON values inside args and cyclic structures with invalid-field', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    for (const args of [cyclic, { f: () => 1 }, { u: undefined }, { b: 1n }, { n: Number.NaN }, { d: new Date(0) }, { a: sparse([0, 'x'], [2, 'y']) }]) {
      refused(decodeRequest({ ...request, args }), 'invalid-field');
    }
    refused(decodeRequest({ ...request, args: { a: Object.assign([1], { extra: 2 }) } }), 'invalid-field');
    refused(decodeRequest({ ...request, args: { a: new Array(4_294_967_295) } }), 'invalid-field');
    refused(decodeRequest({ ...request, args: { a: new Uint8Array(2) } }), 'invalid-field');
    expect(decodeRequest({ ...request, args: { list: [1, 'two', null, { three: [true] }] } }).ok).toBe(true);
  });

  it('accepts deep nesting without recursion and without a depth cap', () => {
    let nested: unknown = 'leaf';
    for (let depth = 0; depth < 200_000; depth++) nested = [nested];
    expect(decodeRequest({ ...request, args: { nested } }).ok).toBe(true);
  });

  it('accepts long ids, long verbs and many keys', () => {
    const args = Object.fromEntries(Array.from({ length: 5_000 }, (_, index) => [`k${index}`, index]));
    expect(decodeRequest({ ...request, id: 'i'.repeat(100_000), verb: 'v'.repeat(100_000), args }).ok).toBe(true);
  });
});

describe('decodeResponse', () => {
  it('accepts a success and a failure response', () => {
    expect(decodeResponse(okResponse)).toEqual({ ok: true, value: okResponse });
    expect(decodeResponse(errorResponse)).toEqual({ ok: true, value: errorResponse });
  });

  it('decodeResponse accepts only a closed-set error code', () => {
    expect(HOSTD_ERROR_CODES).toHaveLength(8);
    for (const code of HOSTD_ERROR_CODES) {
      expect(decodeResponse({ ...errorResponse, error: { code } })).toEqual({
        ok: true,
        value: { ...errorResponse, error: { code } },
      });
    }
    for (const code of ['', 'Busy', 'unknown', 'constructor', '__proto__', 'toString']) {
      refused(decodeResponse({ ...errorResponse, error: { code } }), 'unknown-error-code');
    }
    refused(decodeResponse({ ...errorResponse, error: { code: 3 } }), 'invalid-field');
    refused(decodeResponse({ ...errorResponse, error: {} }), 'invalid-field');
    refused(decodeResponse({ ...errorResponse, error: null }), 'invalid-field');
    refused(decodeResponse({ ...errorResponse, error: 'busy' }), 'invalid-field');
    refused(decodeResponse({ ...errorResponse, error: { code: 'busy', message: 'x' } }), 'unknown-key');
  });

  it('refuses a version other than 1, unknown keys and mixed shapes', () => {
    refused(decodeResponse({ ...okResponse, v: 2 }), 'unsupported-version');
    refused(decodeResponse({ ...okResponse, extra: 1 }), 'unknown-key');
    refused(decodeResponse({ ...okResponse, error: { code: 'busy' } }), 'unknown-key');
    refused(decodeResponse({ ...errorResponse, result: {} }), 'unknown-key');
    refused(decodeResponse({ ...okResponse, ok: 'yes' }), 'invalid-field');
    refused(decodeResponse({ ...okResponse, id: 5 }), 'invalid-field');
    refused(decodeResponse({ ...okResponse, result: null }), 'invalid-field');
    refused(decodeResponse({ ...okResponse, result: [] }), 'invalid-field');
    const withoutResult = without(okResponse, 'result');
    refused(decodeResponse(withoutResult), 'invalid-field');
    const withoutError = without(errorResponse, 'error');
    refused(decodeResponse(withoutError), 'invalid-field');
  });
});

describe('decodeHello', () => {
  it('accepts a hello', () => {
    expect(decodeHello(hello)).toEqual({ ok: true, value: hello });
    expect(decodeHello({ ...hello, verbs: [] }).ok).toBe(true);
  });

  it('refuses a protocol other than 1, unknown keys and wrong field types', () => {
    refused(decodeHello({ ...hello, protocol: 2 }), 'unsupported-version');
    refused(decodeHello({ ...hello, protocol: '1' }), 'invalid-field');
    refused(decodeHello({ ...hello, extra: true }), 'unknown-key');
    refused(decodeHello({ ...hello, hello: 'other' }), 'invalid-field');
    refused(decodeHello({ ...hello, agent: 1 }), 'invalid-field');
    refused(decodeHello({ ...hello, verbs: ['ping', 1] }), 'invalid-field');
    const withoutAgent = without(hello, 'agent');
    refused(decodeHello(withoutAgent), 'invalid-field');
  });

  it('decodeHello refuses non-array verbs and array holes with invalid-field', () => {
    for (const verbs of [1, 'ping', { 0: 'ping' }, null, undefined, new Set(['ping']), new Map()]) {
      refused(decodeHello({ ...hello, verbs }), 'invalid-field');
    }
    refused(decodeHello({ ...hello, verbs: sparse([0, 'ping'], [2, 'run']) }), 'invalid-field');
    refused(decodeHello({ ...hello, verbs: new Array(4_294_967_295) }), 'invalid-field');
    refused(decodeHello({ ...hello, verbs: Object.assign(new Array(4_294_967_295), { 0: 'ping' }) }), 'invalid-field');
    const extra = Object.assign(['ping'], { extra: 'x' });
    refused(decodeHello({ ...hello, verbs: extra }), 'invalid-field');
  });

  it('decodeHello refuses array-like verbs with invalid-field', () => {
    refused(decodeHello({ ...hello, verbs: { length: 2, 0: 'a', 1: 'b' } }), 'invalid-field');
    refused(decodeHello({ ...hello, verbs: new Proxy(['ping'], {}) }), 'invalid-field');
    refused(decodeHello({ ...hello, verbs: Object.defineProperty(['ping'], '0', { get: () => 'x', enumerable: true }) }), 'invalid-field');
  });

  it('accepts a verbs list of any length within the frame limit', () => {
    const verbs = Array.from({ length: 50_000 }, (_, index) => `verb-${index}`);
    expect(decodeHello({ ...hello, verbs }).ok).toBe(true);
  });
});

describe('bytes payload', () => {
  it('encodes and decodes bytes', () => {
    const data = Uint8Array.from([0, 1, 2, 250, 251, 252, 253]);
    expect(encodeBytes(data)).toEqual({ bytes: 7, b64: 'AAEC+vv8/Q==' });
    expect(decodeBytes(encodeBytes(data))).toEqual({ ok: true, value: data });
    expect(decodeBytes({ bytes: 0, b64: '' })).toEqual({ ok: true, value: new Uint8Array(0) });
    expect(encodeBytes(data.subarray(2, 5))).toEqual({ bytes: 3, b64: 'Avr7' });
    expect(decodeBytes({ bytes: 1, b64: 'AA==' })).toEqual({ ok: true, value: new Uint8Array(1) });
    expect(decodeBytes({ bytes: 2, b64: 'AAA=' })).toEqual({ ok: true, value: new Uint8Array(2) });
  });

  it('decodeBytes refuses a payload whose decoded length differs from its declared count', () => {
    expect(decodeBytes({ bytes: 3, b64: 'AAEC' }).ok).toBe(true);
    refused(decodeBytes({ bytes: 4, b64: 'AAEC' }), 'bytes-mismatch');
    refused(decodeBytes({ bytes: 2, b64: 'AAEC' }), 'bytes-mismatch');
    refused(decodeBytes({ bytes: 0, b64: 'AAEC' }), 'bytes-mismatch');
    refused(decodeBytes({ bytes: 2, b64: 'AA==' }), 'bytes-mismatch');
    refused(decodeBytes({ bytes: 1, b64: '' }), 'bytes-mismatch');
  });

  it('refuses invalid base64, unsafe counts and wrong field types', () => {
    refused(decodeBytes({ bytes: 3, b64: 'AAE' }), 'bytes-mismatch');
    refused(decodeBytes({ bytes: 3, b64: 'AA*C' }), 'bytes-mismatch');
    refused(decodeBytes({ bytes: 3, b64: 'A===' }), 'bytes-mismatch');
    refused(decodeBytes({ bytes: 3, b64: '=AAA' }), 'bytes-mismatch');
    refused(decodeBytes({ bytes: 1, b64: 'AA=A' }), 'bytes-mismatch');
    refused(decodeBytes({ bytes: 1, b64: 'AA==\n' }), 'bytes-mismatch');
    for (const bytes of [-1, 1.5, Number.NaN, 2 ** 53, Number.POSITIVE_INFINITY]) {
      refused(decodeBytes({ bytes, b64: 'AAEC' }), 'bytes-mismatch');
    }
    refused(decodeBytes({ bytes: '3', b64: 'AAEC' }), 'invalid-field');
    refused(decodeBytes({ bytes: 3, b64: 3 }), 'invalid-field');
    refused(decodeBytes({ bytes: 3 }), 'invalid-field');
    refused(decodeBytes({ bytes: 3, b64: 'AAEC', extra: 1 }), 'unknown-key');
  });
});

describe('envelopes over line framing', () => {
  it('encode then decode round-trips every envelope shape', () => {
    const data = Uint8Array.from([9, 8, 7, 6, 5]);
    const withBytes = { ...okResponse, result: { chunk: encodeBytes(data) } };
    const frames = [request, okResponse, errorResponse, hello, withBytes];
    const decoder = new FrameDecoder();
    const received = frames.flatMap((frame) => {
      const result = decoder.push(encodeFrame(frame));
      expect(result.error).toBeUndefined();
      return [...result.frames];
    });
    expect(received).toEqual(frames);
    expect(decodeRequest(received[0])).toEqual({ ok: true, value: request });
    expect(decodeResponse(received[1])).toEqual({ ok: true, value: okResponse });
    expect(decodeResponse(received[2])).toEqual({ ok: true, value: errorResponse });
    expect(decodeHello(received[3])).toEqual({ ok: true, value: hello });
    const response = decodeResponse(received[4]);
    expect(response.ok && response.value.ok && decodeBytes(response.value.result.chunk)).toEqual({ ok: true, value: data });
  });
});
