import { Buffer } from 'node:buffer';
import { types } from 'node:util';
import { HOSTD_ERROR_CODES, type DecodeErrorCode, type DecodeResult, type HostdErrorCode } from './errors.js';

export interface HostdRequest {
  readonly v: 1;
  readonly id: string;
  readonly epoch: number;
  readonly verb: string;
  readonly args: Readonly<Record<string, unknown>>;
}

export type HostdResponse =
  | { readonly v: 1; readonly id: string; readonly ok: true; readonly result: Readonly<Record<string, unknown>> }
  | { readonly v: 1; readonly id: string; readonly ok: false; readonly error: { readonly code: HostdErrorCode } };

export interface HostdHello {
  readonly hello: 'fleet-hostd';
  readonly protocol: 1;
  readonly agent: string;
  readonly verbs: readonly string[];
}

export interface BytesPayload {
  readonly bytes: number;
  readonly b64: string;
}

const REQUEST_KEYS: readonly string[] = ['v', 'id', 'epoch', 'verb', 'args'];
const RESPONSE_KEYS: readonly string[] = ['v', 'id', 'ok', 'result', 'error'];
const HELLO_KEYS: readonly string[] = ['hello', 'protocol', 'agent', 'verbs'];
const BYTES_KEYS: readonly string[] = ['bytes', 'b64'];
const ERROR_KEYS: readonly string[] = ['code'];
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

const ABSENT = Symbol('absent');
const ACCESSOR = Symbol('accessor');

function refuse(code: DecodeErrorCode): { readonly ok: false; readonly code: DecodeErrorCode } {
  return { ok: false, code };
}

/** The own data value of `key`; never runs a getter. */
function peek(target: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  if (descriptor === undefined) return ABSENT;
  return 'value' in descriptor ? descriptor.value : ACCESSOR;
}

/** A plain object: not null, not a Proxy, not an array, prototype is Object.prototype or null. */
function asPlain(value: unknown): object | null {
  if (typeof value !== 'object' || value === null) return null;
  if (types.isProxy(value) || Array.isArray(value)) return null;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null ? value : null;
}

function isIndexKey(key: string | symbol, length: number): boolean {
  if (typeof key !== 'string') return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length && String(index) === key;
}

function isArrayLike(target: object): boolean {
  const length = peek(target, 'length');
  if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) return false;
  return Reflect.ownKeys(target).every((key) => key === 'length' || isIndexKey(key, length));
}

/** The envelope container: a plain object that is not array-like. */
function asRecord(value: unknown): object | null {
  const plain = asPlain(value);
  return plain === null || isArrayLike(plain) ? null : plain;
}

function hasOnlyKeys(target: object, allowed: readonly string[]): boolean {
  return Reflect.ownKeys(target).every((key) => typeof key === 'string' && allowed.includes(key));
}

function isEpoch(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Reads a dense array of strings without running getters; null for anything else. */
function readStringArray(value: unknown): string[] | null {
  if (typeof value !== 'object' || value === null || types.isProxy(value) || !Array.isArray(value)) return null;
  // A sparse array's own keys are fewer than its length, so an enormous length costs nothing here.
  if (Reflect.ownKeys(value).length !== value.length + 1) return null;
  const out: string[] = [];
  for (let index = 0; index < value.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (descriptor === undefined || !('value' in descriptor) || typeof descriptor.value !== 'string') return null;
    out.push(descriptor.value);
  }
  return out;
}

/**
 * Checks an opaque `args` or `result` value: a plain JSON object whose every nested value is plain
 * JSON data. Walks iteratively, so depth is bounded only by the frame size, and visits each object
 * once, so a cycle or a shared reference is refused rather than followed.
 */
function checkOpaque(root: unknown): DecodeErrorCode | null {
  if (asPlain(root) === null) return 'invalid-field';
  const seen = new Set<object>();
  const pending: unknown[] = [root];
  let sawProto = false;
  let sawInvalid = false;
  while (pending.length > 0) {
    const value = pending.pop();
    if (value === null || typeof value === 'string' || typeof value === 'boolean') continue;
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) sawInvalid = true;
      continue;
    }
    if (typeof value !== 'object' || types.isProxy(value) || seen.has(value)) {
      sawInvalid = true;
      continue;
    }
    seen.add(value);
    const keys = Reflect.ownKeys(value);
    // `__proto__` is checked before any shape check, so it is reported as `unknown-key` even when it
    // sits in an object or array that would otherwise fail the dense-array or prototype check.
    if (keys.includes('__proto__')) {
      sawProto = true;
      continue;
    }
    if (Array.isArray(value)) {
      if (keys.length !== value.length + 1) {
        sawInvalid = true;
        continue;
      }
      for (let index = 0; index < value.length; index++) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        if (descriptor === undefined || !('value' in descriptor)) sawInvalid = true;
        else pending.push(descriptor.value);
      }
      continue;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      sawInvalid = true;
      continue;
    }
    for (const key of keys) {
      const descriptor = typeof key === 'string' ? Object.getOwnPropertyDescriptor(value, key) : undefined;
      if (descriptor === undefined || !('value' in descriptor)) sawInvalid = true;
      else pending.push(descriptor.value);
    }
  }
  if (sawProto) return 'unknown-key';
  return sawInvalid ? 'invalid-field' : null;
}

export function decodeRequest(input: unknown): DecodeResult<HostdRequest> {
  const target = asRecord(input);
  if (target === null) return refuse('not-an-object');
  const v = peek(target, 'v');
  if (typeof v === 'number' && v !== 1) return refuse('unsupported-version');
  if (!hasOnlyKeys(target, REQUEST_KEYS)) return refuse('unknown-key');
  const id = peek(target, 'id');
  const epoch = peek(target, 'epoch');
  const verb = peek(target, 'verb');
  if (v !== 1 || typeof id !== 'string' || typeof verb !== 'string' || !isEpoch(epoch)) return refuse('invalid-field');
  const args = peek(target, 'args');
  const problem = checkOpaque(args);
  if (problem !== null) return refuse(problem);
  return { ok: true, value: { v: 1, id, epoch, verb, args: args as Record<string, unknown> } };
}

function decodeErrorBody(input: unknown): DecodeResult<{ readonly code: HostdErrorCode }> {
  const target = asPlain(input);
  if (target === null) return refuse('invalid-field');
  if (!hasOnlyKeys(target, ERROR_KEYS)) return refuse('unknown-key');
  const code = peek(target, 'code');
  if (typeof code !== 'string') return refuse('invalid-field');
  if (!(HOSTD_ERROR_CODES as readonly string[]).includes(code)) return refuse('unknown-error-code');
  return { ok: true, value: { code: code as HostdErrorCode } };
}

export function decodeResponse(input: unknown): DecodeResult<HostdResponse> {
  const target = asRecord(input);
  if (target === null) return refuse('not-an-object');
  const v = peek(target, 'v');
  if (typeof v === 'number' && v !== 1) return refuse('unsupported-version');
  if (!hasOnlyKeys(target, RESPONSE_KEYS)) return refuse('unknown-key');
  const id = peek(target, 'id');
  const ok = peek(target, 'ok');
  if (v !== 1 || typeof id !== 'string' || typeof ok !== 'boolean') return refuse('invalid-field');
  if (ok) {
    if (peek(target, 'error') !== ABSENT) return refuse('unknown-key');
    const result = peek(target, 'result');
    const problem = checkOpaque(result);
    if (problem !== null) return refuse(problem);
    return { ok: true, value: { v: 1, id, ok: true, result: result as Record<string, unknown> } };
  }
  if (peek(target, 'result') !== ABSENT) return refuse('unknown-key');
  const error = decodeErrorBody(peek(target, 'error'));
  if (!error.ok) return error;
  return { ok: true, value: { v: 1, id, ok: false, error: error.value } };
}

export function decodeHello(input: unknown): DecodeResult<HostdHello> {
  const target = asRecord(input);
  if (target === null) return refuse('not-an-object');
  const protocol = peek(target, 'protocol');
  if (typeof protocol === 'number' && protocol !== 1) return refuse('unsupported-version');
  if (!hasOnlyKeys(target, HELLO_KEYS)) return refuse('unknown-key');
  const agent = peek(target, 'agent');
  const verbs = readStringArray(peek(target, 'verbs'));
  if (peek(target, 'hello') !== 'fleet-hostd' || protocol !== 1 || typeof agent !== 'string' || verbs === null) {
    return refuse('invalid-field');
  }
  return { ok: true, value: { hello: 'fleet-hostd', protocol: 1, agent, verbs } };
}

export function encodeBytes(data: Uint8Array): BytesPayload {
  return { bytes: data.byteLength, b64: Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64') };
}

/** Decodes a bytes payload; the decoded length is computed from the text before anything is allocated. */
export function decodeBytes(input: unknown): DecodeResult<Uint8Array> {
  const target = asRecord(input);
  if (target === null) return refuse('not-an-object');
  if (!hasOnlyKeys(target, BYTES_KEYS)) return refuse('unknown-key');
  const bytes = peek(target, 'bytes');
  const b64 = peek(target, 'b64');
  if (typeof bytes !== 'number' || typeof b64 !== 'string') return refuse('invalid-field');
  if (!BASE64_PATTERN.test(b64)) return refuse('bytes-mismatch');
  const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  // Only a length divisible by four can yield a whole byte count, so the comparison also refuses bad
  // padding, and a negative, fractional or unsafe count never matches.
  if ((b64.length / 4) * 3 - padding !== bytes) return refuse('bytes-mismatch');
  return { ok: true, value: new Uint8Array(Buffer.from(b64, 'base64')) };
}
