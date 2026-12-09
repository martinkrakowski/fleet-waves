import { types } from 'node:util';
import { decodeRequest } from '../envelope.js';
import type { DecodeErrorCode, DecodeResult } from '../errors.js';

export type HostProbeArgs = Record<string, never>;

export interface HostProbeResult {
  readonly agentVersion: string;
  readonly protocolVersion: number;
  readonly worktreeRoots: readonly string[];
}

const HOST_PROBE_ARGS_KEYS: readonly string[] = [];
const HOST_PROBE_RESULT_KEYS = ['agentVersion', 'protocolVersion', 'worktreeRoots'] as const;
const MAX_AGENT_VERSION_LENGTH = 128;
const MAX_WORKTREE_ROOTS = 64;

export function fail(code: DecodeErrorCode): { readonly ok: false; readonly code: DecodeErrorCode } {
  return { ok: false, code };
}

function hasPlainPrototype(value: object): boolean {
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

function isArrayLike(value: object): boolean {
  const length: unknown = Object.getOwnPropertyDescriptor(value, 'length')?.value;
  return (
    typeof length === 'number' &&
    Number.isSafeInteger(length) &&
    length > 0 &&
    Object.getOwnPropertyDescriptor(value, '0') !== undefined
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !types.isProxy(value) &&
    !Array.isArray(value) &&
    hasPlainPrototype(value)
  );
}

function closedFields(record: Record<string, unknown>, allowed: readonly string[]): DecodeResult<ReadonlyMap<string, unknown>> {
  const fields = new Map<string, unknown>();
  for (const key of Reflect.ownKeys(record)) {
    if (typeof key !== 'string' || !allowed.includes(key)) return fail('unknown-key');
    fields.set(key, record[key]);
  }
  return { ok: true, value: fields };
}

/**
 * Reads a closed-shape top-level verb payload. Plainness is judged here
 * (`not-an-object`); nested validation and snapshotting are delegated to
 * `decodeRequest`, so getters, traps, sparse arrays, symbols and `__proto__`
 * are refused without being invoked. Returned values are independent copies.
 */
export function readClosedFields(input: unknown, allowed: readonly string[]): DecodeResult<ReadonlyMap<string, unknown>> {
  if (!isPlainRecord(input) || isArrayLike(input)) return fail('not-an-object');
  const wrapped = decodeRequest({ v: 1, id: 'verb', epoch: 0, verb: 'verb', args: input });
  if (!wrapped.ok) return wrapped;
  return closedFields(wrapped.value.args, allowed);
}

/** Reads a nested object that `readClosedFields` has already validated and copied. */
export function readNestedFields(value: unknown, allowed: readonly string[]): DecodeResult<ReadonlyMap<string, unknown>> {
  if (!isPlainRecord(value)) return fail('invalid-field');
  return closedFields(value, allowed);
}

/** A dense array (already copied by `readClosedFields`) of at most `max` items. */
export function readList(value: unknown, max: number): DecodeResult<readonly unknown[]> {
  if (!Array.isArray(value) || value.length > max) return fail('invalid-field');
  return { ok: true, value: value as readonly unknown[] };
}

export function isPosixAbsolutePath(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('/') && !value.includes('\0');
}

export function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function decodeHostProbeArgs(input: unknown): DecodeResult<HostProbeArgs> {
  const shape = readClosedFields(input, HOST_PROBE_ARGS_KEYS);
  if (!shape.ok) return shape;
  return { ok: true, value: {} };
}

export function decodeHostProbeResult(input: unknown): DecodeResult<HostProbeResult> {
  const shape = readClosedFields(input, HOST_PROBE_RESULT_KEYS);
  if (!shape.ok) return shape;
  const agentVersion = shape.value.get('agentVersion');
  const protocolVersion = shape.value.get('protocolVersion');
  if (typeof agentVersion !== 'string' || agentVersion.length === 0 || agentVersion.length > MAX_AGENT_VERSION_LENGTH) {
    return fail('invalid-field');
  }
  if (typeof protocolVersion !== 'number' || !Number.isSafeInteger(protocolVersion) || protocolVersion < 1) {
    return fail('invalid-field');
  }
  const roots = readList(shape.value.get('worktreeRoots'), MAX_WORKTREE_ROOTS);
  if (!roots.ok) return roots;
  const worktreeRoots: string[] = [];
  for (const root of roots.value) {
    if (!isPosixAbsolutePath(root)) return fail('invalid-field');
    worktreeRoots.push(root);
  }
  return { ok: true, value: { agentVersion, protocolVersion, worktreeRoots } };
}
