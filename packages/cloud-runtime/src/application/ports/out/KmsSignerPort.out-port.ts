/**
 * KmsSignerPort (FC7B): outbound port for signing a bounded payload with a
 * KMS-held key. The port is defined before any adapter exists: the shared
 * in-memory fake under `__tests__` is the only implementation, and the shared
 * contract suite pins its semantics so a later real adapter cannot drift from
 * the fake.
 *
 * No key material ever appears in any request, result or exported type; the
 * signature is a branded opaque string. Every input is untrusted:
 * `keyHandle` and `payload` are each read exactly once through
 * `snapshotPlainData` from `@fleet/shared` (single-snapshot rule), so no
 * getter and no Proxy `get` trap ever runs, and every failure is a typed
 * `{ ok: false, reason }` result, never a throw and never a guessed state.
 *
 * Cost bounds: `snapshotPlainData` with the fixed KMS limits is O(1) (bounded
 * by `maxNodes`, `maxKeys`, `maxArrayLength`, `maxDepth`, `maxStringLength`);
 * the identifier checks are O(1) (length-capped before any regex); the payload
 * byte-length check is O(1) (`content.length <= MAX_SIGN_PAYLOAD_BYTES`
 * enforced by the snapshot, followed by one bounded UTF-8 encode).
 */

import { snapshotPlainData } from '@fleet/shared';
import type { IsProxy } from '@fleet/shared';

/** KMS availability as seen by the caller; mirrored by value from tenancy's domain. */
export type KmsHealth = 'healthy' | 'degraded' | 'down';

/** The single bound shared by `maxStringLength` and payload byte-length validation. */
export const MAX_SIGN_PAYLOAD_BYTES = 65_536 as const;

export interface KmsKeyHandle {
  readonly keyId: string;
  readonly algorithm: string;
  readonly health: KmsHealth;
}

/** An opaque, branded signature; its bytes are never inspected here. */
export type OpaqueSignature = string & { readonly __brand: 'OpaqueSignature' };

export interface SignPayload {
  /** UTF-8 payload bounded to `MAX_SIGN_PAYLOAD_BYTES` bytes. */
  readonly content: string;
}

/** Why a signature was refused; never carries key or payload detail. */
export type SignRefusalReason = 'invalid-request' | 'unavailable' | 'unknown-key';

export type SignResult =
  | {
      readonly ok: true;
      readonly signature: OpaqueSignature;
      readonly keyId: string;
      readonly algorithm: string;
    }
  | { readonly ok: false; readonly reason: SignRefusalReason };

export interface KmsSignerPort {
  sign(keyHandle: KmsKeyHandle, payload: SignPayload): Promise<SignResult>;
}

/** Domain-sized snapshot limits for one key handle and one payload. */
const KMS_LIMITS = {
  maxDepth: 2,
  maxKeys: 8,
  maxArrayLength: 1,
  maxNodes: 16,
  maxStringLength: MAX_SIGN_PAYLOAD_BYTES,
} as const;

/** The longest any single identifier string may be. */
const MAX_STRING_LENGTH = 300;

const KEY_HANDLE_KEYS = ['keyId', 'algorithm', 'health'] as const;
const PAYLOAD_KEYS = ['content'] as const;

const PROTOTYPE_POLLUTING_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];

function invalidRequest(): { readonly ok: false; readonly reason: 'invalid-request' } {
  return { ok: false, reason: 'invalid-request' };
}

/**
 * True when the frozen snapshot value is a plain non-array object carrying
 * exactly the given own keys and no prototype-polluting key. The snapshot
 * already refused accessors, Proxies, symbol keys, non-enumerable keys,
 * sparse arrays and cycles, so this is one enumeration of at most
 * `maxKeys` bounded keys. O(1).
 */
function hasExactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const ownKeys = Object.keys(value);
  if (ownKeys.length !== keys.length) {
    return false;
  }
  for (const key of ownKeys) {
    if (!keys.includes(key) || PROTOTYPE_POLLUTING_KEYS.includes(key)) {
      return false;
    }
  }
  return true;
}

/** O(1): a non-empty identifier string, length-capped before any scan. */
function isValidIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_STRING_LENGTH;
}

export type ValidateSignInputsResult =
  | { readonly ok: true; readonly keyHandle: KmsKeyHandle; readonly payload: SignPayload }
  | { readonly ok: false; readonly reason: SignRefusalReason };

/**
 * Validate the untrusted `keyHandle` and `payload` shapes. `isProxy` is a
 * required positional parameter with no default: production call sites pass
 * `types.isProxy` from `node:util`. `keyHandle` is snapshotted at most once
 * per call and `payload` at most once per call; all fields (`keyId`,
 * `algorithm`, `health`, `content`) are read from the single frozen snapshot
 * of each input, so no getter and no Proxy `get` trap ever runs and no value
 * can change between check and use.
 *
 * Fail-closed health: a `health` string other than `'healthy'` (including
 * `'degraded'`, `'down'` and any unrecognised string) refuses with
 * `unavailable`; a missing, `null` or non-string `health` refuses with
 * `invalid-request`. A payload over `MAX_SIGN_PAYLOAD_BYTES` UTF-8 bytes
 * refuses with `invalid-request`.
 *
 * Cost bound: O(1) — two bounded snapshots, one bounded key enumeration per
 * object, length-capped per-field checks and one bounded UTF-8 encode.
 */
export function validateSignInputs(
  keyHandle: unknown,
  payload: unknown,
  isProxy: IsProxy,
): ValidateSignInputsResult {
  const keySnapshot = snapshotPlainData(keyHandle, isProxy, KMS_LIMITS);
  if (!keySnapshot.ok) {
    return invalidRequest();
  }
  const keyRoot = keySnapshot.value;
  if (!hasExactKeys(keyRoot, KEY_HANDLE_KEYS)) {
    return invalidRequest();
  }
  const keyRecord = keyRoot as Record<string, unknown>;
  const keyId = keyRecord.keyId;
  if (!isValidIdentifier(keyId)) {
    return invalidRequest();
  }
  const algorithm = keyRecord.algorithm;
  if (!isValidIdentifier(algorithm)) {
    return invalidRequest();
  }
  const health = keyRecord.health;
  if (typeof health !== 'string') {
    return invalidRequest();
  }
  if (health !== 'healthy') {
    return { ok: false, reason: 'unavailable' };
  }
  const payloadSnapshot = snapshotPlainData(payload, isProxy, KMS_LIMITS);
  if (!payloadSnapshot.ok) {
    return invalidRequest();
  }
  const payloadRoot = payloadSnapshot.value;
  if (!hasExactKeys(payloadRoot, PAYLOAD_KEYS)) {
    return invalidRequest();
  }
  const payloadRecord = payloadRoot as Record<string, unknown>;
  const content = payloadRecord.content;
  if (typeof content !== 'string') {
    return invalidRequest();
  }
  if (new TextEncoder().encode(content).byteLength > MAX_SIGN_PAYLOAD_BYTES) {
    return invalidRequest();
  }
  return {
    ok: true,
    keyHandle: { keyId, algorithm, health: 'healthy' },
    payload: { content },
  };
}
