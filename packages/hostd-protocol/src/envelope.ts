import { Buffer } from 'node:buffer';
import { types } from 'node:util';
import { HOSTD_ERROR_CODES, type DecodeErrorCode, type DecodeResult, type HostdErrorCode } from './errors.js';

export type JsonValue = null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue };
export type JsonObject = { readonly [key: string]: JsonValue };

export interface HostdRequest {
  readonly v: 1;
  readonly id: string;
  readonly epoch: number;
  readonly verb: string;
  readonly args: JsonObject;
}

export type HostdResponse =
  | { readonly v: 1; readonly id: string; readonly ok: true; readonly result: JsonObject }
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

const REQUEST_KEYS = ['v', 'id', 'epoch', 'verb', 'args'] as const;
const RESPONSE_KEYS = ['v', 'id', 'ok', 'result', 'error'] as const;
const ERROR_KEYS = ['code'] as const;
const HELLO_KEYS = ['hello', 'protocol', 'agent', 'verbs'] as const;
const BYTES_KEYS = ['bytes', 'b64'] as const;
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const HELLO_NAME = 'fleet-hostd';

function fail(code: DecodeErrorCode): { readonly ok: false; readonly code: DecodeErrorCode } {
  return { ok: false, code };
}

function succeed<T>(value: T): DecodeResult<T> {
  return { ok: true, value };
}

/** A prototype that is null or exactly this realm's `Object.prototype`. */
function hasPlainPrototype(value: object): boolean {
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

function isPlainObject(value: unknown): value is object {
  return (
    typeof value === 'object' &&
    value !== null &&
    !types.isProxy(value) &&
    !Array.isArray(value) &&
    hasPlainPrototype(value)
  );
}

/** An object that poses as a list: a numeric `length` plus an own `0` element. */
function isArrayLike(value: object): boolean {
  const length: unknown = Object.getOwnPropertyDescriptor(value, 'length')?.value;
  return (
    typeof length === 'number' &&
    Number.isSafeInteger(length) &&
    length > 0 &&
    Object.getOwnPropertyDescriptor(value, '0') !== undefined
  );
}

function dataValue(descriptor: PropertyDescriptor | undefined): { readonly value: unknown } | undefined {
  if (descriptor === undefined || !('value' in descriptor) || descriptor.enumerable !== true) return undefined;
  return { value: descriptor.value };
}

/**
 * Reads the known keys of a closed-shape object without invoking getters or
 * traps. A version key, when named, is judged before any other refusal so a
 * later protocol revision with new keys reports `unsupported-version`.
 */
export function readShape(
  input: unknown,
  allowed: readonly string[],
  versionKey?: string,
): DecodeResult<ReadonlyMap<string, unknown>> {
  if (!isPlainObject(input) || isArrayLike(input)) return fail('not-an-object');
  const values = new Map<string, unknown>();
  let unknownKey = false;
  let invalidField = false;
  for (const key of Reflect.ownKeys(input)) {
    if (typeof key !== 'string' || !allowed.includes(key)) {
      unknownKey = true;
      continue;
    }
    const read = dataValue(Object.getOwnPropertyDescriptor(input, key));
    if (read === undefined) {
      invalidField = true;
      continue;
    }
    values.set(key, read.value);
  }
  const version = versionKey === undefined ? undefined : values.get(versionKey);
  if (typeof version === 'number' && version !== 1) return fail('unsupported-version');
  if (unknownKey) return fail('unknown-key');
  if (invalidField) return fail('invalid-field');
  return succeed(values);
}

/** A nested object that is not a plain object is a wrong-typed field, not a wrong frame. */
export function asNestedFailure(code: DecodeErrorCode): DecodeErrorCode {
  return code === 'not-an-object' ? 'invalid-field' : code;
}

function openContainer(value: object): DecodeResult<readonly unknown[]> {
  if (types.isProxy(value)) return fail('invalid-field');
  if (Object.getOwnPropertySymbols(value).length > 0) return fail('invalid-field');
  const names = Object.getOwnPropertyNames(value);
  if (names.includes('__proto__')) return fail('unknown-key');
  const items: unknown[] = [];
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype) return fail('invalid-field');

    // A hole or an extra own property makes the name count differ from the length.
    if (names.length !== value.length + 1) return fail('invalid-field');
    for (let index = 0; index < value.length; index += 1) {
      const read = dataValue(Object.getOwnPropertyDescriptor(value, String(index)));
      if (read === undefined) return fail('invalid-field');
      items.push(read.value);
    }
    return succeed(items);
  }
  if (!hasPlainPrototype(value)) return fail('invalid-field');
  for (const name of names) {
    const read = dataValue(Object.getOwnPropertyDescriptor(value, name));
    if (read === undefined) return fail('invalid-field');
    items.push(read.value);
  }
  return succeed(items);
}

interface Walk {
  readonly container: object;
  readonly items: readonly unknown[];
  index: number;
}

/** Iterative walk (no recursion, so no depth cap): linear in the size of the value. */
function checkOpaque(root: object): DecodeErrorCode | undefined {
  const opened = openContainer(root);
  if (!opened.ok) return opened.code;
  const done = new Set<object>();
  const onPath = new Set<object>([root]);
  const stack: Walk[] = [{ container: root, items: opened.value, index: 0 }];
  while (stack.length > 0) {
    const top = stack[stack.length - 1];
    if (top.index >= top.items.length) {
      stack.pop();
      onPath.delete(top.container);
      done.add(top.container);
      continue;
    }
    const item = top.items[top.index];
    top.index += 1;
    if (item === null || typeof item === 'boolean' || typeof item === 'string') continue;
    if (typeof item === 'number') {
      if (!Number.isFinite(item)) return 'invalid-field';
      continue;
    }
    if (typeof item !== 'object') return 'invalid-field';
    if (onPath.has(item)) return 'invalid-field';
    if (done.has(item)) continue;
    const child = openContainer(item);
    if (!child.ok) return child.code;
    onPath.add(item);
    stack.push({ container: item, items: child.value, index: 0 });
  }
  return undefined;
}

/**
 * An independent copy of a validated value, so later mutation of the caller's
 * input cannot change what was accepted. Iterative, preserves shared
 * references, and reads only data properties already proven by `checkOpaque`.
 */
function snapshotOpaque(root: object): JsonObject {
  const fresh = (source: object): Record<string, unknown> =>
    (Array.isArray(source) ? new Array<unknown>(source.length) : {}) as Record<string, unknown>;
  const copies = new Map<object, Record<string, unknown>>();
  const rootCopy = fresh(root);
  copies.set(root, rootCopy);
  const pending: object[] = [root];
  while (pending.length > 0) {
    const source = pending.pop() as Record<string, unknown>;
    const target = copies.get(source) as Record<string, unknown>;
    for (const name of Object.keys(source)) {
      const item = source[name];
      if (typeof item === 'object' && item !== null) {
        let copy = copies.get(item);
        if (copy === undefined) {
          copy = fresh(item);
          copies.set(item, copy);
          pending.push(item);
        }
        target[name] = copy;
      } else {
        target[name] = item;
      }
    }
  }
  return rootCopy as JsonObject;
}

export function decodeOpaque(value: unknown): DecodeResult<JsonObject> {
  if (!isPlainObject(value)) return fail('invalid-field');
  const code = checkOpaque(value);
  return code === undefined ? succeed(snapshotOpaque(value)) : fail(code);
}

function decodeStringList(value: unknown): DecodeResult<readonly string[]> {
  if (types.isProxy(value) || !Array.isArray(value)) return fail('invalid-field');
  const opened = openContainer(value);
  if (!opened.ok) return opened;
  const verbs: string[] = [];
  for (const item of opened.value) {
    if (typeof item !== 'string') return fail('invalid-field');
    verbs.push(item);
  }
  return succeed(verbs);
}

export function decodeRequest(input: unknown): DecodeResult<HostdRequest> {
  const shape = readShape(input, REQUEST_KEYS, 'v');
  if (!shape.ok) return shape;
  const { value: fields } = shape;
  const id = fields.get('id');
  const epoch = fields.get('epoch');
  const verb = fields.get('verb');
  if (fields.get('v') !== 1 || typeof id !== 'string' || typeof verb !== 'string') return fail('invalid-field');
  if (typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 0) return fail('invalid-field');
  const args = decodeOpaque(fields.get('args'));
  if (!args.ok) return args;
  return succeed({ v: 1, id, epoch, verb, args: args.value });
}

export function decodeResponse(input: unknown): DecodeResult<HostdResponse> {
  const shape = readShape(input, RESPONSE_KEYS, 'v');
  if (!shape.ok) return shape;
  const { value: fields } = shape;
  const id = fields.get('id');
  const ok = fields.get('ok');
  if (fields.get('v') !== 1 || typeof id !== 'string' || typeof ok !== 'boolean') return fail('invalid-field');
  if (ok) {
    if (fields.has('error')) return fail('unknown-key');
    const result = decodeOpaque(fields.get('result'));
    if (!result.ok) return result;
    return succeed({ v: 1, id, ok: true, result: result.value });
  }
  if (fields.has('result')) return fail('unknown-key');
  const error = readShape(fields.get('error'), ERROR_KEYS);
  if (!error.ok) return fail(asNestedFailure(error.code));
  const code = error.value.get('code');
  if (typeof code !== 'string') return fail('invalid-field');
  const known = HOSTD_ERROR_CODES.find((candidate) => candidate === code);
  if (known === undefined) return fail('unknown-error-code');
  return succeed({ v: 1, id, ok: false, error: { code: known } });
}

export function decodeHello(input: unknown): DecodeResult<HostdHello> {
  const shape = readShape(input, HELLO_KEYS, 'protocol');
  if (!shape.ok) return shape;
  const { value: fields } = shape;
  const agent = fields.get('agent');
  if (fields.get('hello') !== HELLO_NAME || fields.get('protocol') !== 1 || typeof agent !== 'string') {
    return fail('invalid-field');
  }
  const verbs = decodeStringList(fields.get('verbs'));
  if (!verbs.ok) return verbs;
  return succeed({ hello: HELLO_NAME, protocol: 1, agent, verbs: verbs.value });
}

export function encodeBytes(data: Uint8Array): BytesPayload {
  return {
    bytes: data.byteLength,
    b64: Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64'),
  };
}

/**
 * Strict padded canonical base64: `bytes` is a non-negative safe integer, the
 * length is a multiple of four, only the standard alphabet and at most two
 * trailing `=` appear, the unused bits of a padded last character are zero,
 * and the decoded length equals `bytes`.
 */
export function decodeBytes(input: unknown): DecodeResult<Uint8Array> {
  const shape = readShape(input, BYTES_KEYS);
  if (!shape.ok) return shape;
  const bytes = shape.value.get('bytes');
  const b64 = shape.value.get('b64');
  if (typeof bytes !== 'number' || typeof b64 !== 'string') return fail('invalid-field');
  if (!Number.isSafeInteger(bytes) || bytes < 0) return fail('bytes-mismatch');
  if (b64.length % 4 !== 0) return fail('bytes-mismatch');
  if (!BASE64_PATTERN.test(b64)) return fail('bytes-mismatch');
  const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  if (padding > 0) {
    const unusedBits = padding === 1 ? 0b11 : 0b1111;
    const last = BASE64_ALPHABET.indexOf(b64.charAt(b64.length - padding - 1));
    if ((last & unusedBits) !== 0) return fail('bytes-mismatch');
  }
  const decoded = Buffer.from(b64, 'base64');
  if (decoded.length !== bytes) return fail('bytes-mismatch');
  return succeed(new Uint8Array(decoded));
}
