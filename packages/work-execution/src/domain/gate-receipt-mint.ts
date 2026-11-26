/**
 * FC8H: pure host-side seal-then-gate receipt minting and attempt-token
 * negative scope guards. Domain-only: no port, no adapter, no persistence,
 * no clock read, no randomness, no I/O, no `console`. Hostile inputs are read
 * through the shared `snapshotPlainData` deep-copy guard, so no getter and no
 * Proxy `get` trap ever runs, and no rejected input value is ever echoed into
 * a refusal reason, error or log.
 *
 * The receipt minting trusts nothing the attempt reported: a verification
 * receipt is minted only from a fresh VM's exit status and is bound to the
 * host-side sealed digest.
 */

import { containsSecretShape, snapshotPlainData, type IsProxy } from '@fleet/shared';

/** The minted receipt: authoritative because its source is a fresh VM exit. */
export interface MintedVmGateReceipt {
  readonly attemptId: string;
  readonly vmId: string;
  readonly sealedDigest: string;
  readonly exitCode: number;
  /**
   * Mirrors `Extract<EvidenceResultValue, 'pass' | 'fail'>`
   * (`@fleet/evidence-and-acceptance`'s domain type). The domain layer may
   * only import `@fleet/shared` (`.architecture/invariants/layer-rules.yaml`),
   * so the type is not reused directly here; the equivalence is pinned by the
   * parity test in `gate-receipt-mint.test.ts`: if either side drifts, that
   * test stops compiling.
   */
  readonly result: 'pass' | 'fail';
  readonly source: 'fresh-vm-exit';
  readonly authoritative: true;
}

/** Why the mint refused. */
export type MintGateReceiptRefusalReason =
  | 'invalid-input'
  | 'invalid-sealed-digest'
  | 'digest-mismatch'
  | 'invalid-gate-exit'
  | 'invalid-vm-id'
  | 'invalid-attempt-id';

export type MintGateReceiptResult =
  | { readonly ok: true; readonly receipt: MintedVmGateReceipt }
  | { readonly ok: false; readonly reason: MintGateReceiptRefusalReason };

/** What an attempt-scoped token may be asked to append onto. */
export type RecordAppendKind = 'receipt' | 'usage-row' | 'grant' | 'candidate-note';

/** An attempt-scoped credential: append rights for one attempt's artifacts only. */
export interface AttemptScopedToken {
  readonly kind: 'attempt-scoped';
  readonly attemptId: string;
  readonly vmId: string;
  readonly scopes: readonly string[];
}

/** Why the append check refused. */
export type AttemptTokenAppendRefusalReason =
  | 'invalid-input'
  | 'missing-candidate-note-scope'
  | 'attempt-token-cannot-append-receipt'
  | 'attempt-token-cannot-append-usage-row'
  | 'attempt-token-cannot-append-grant';

export type AttemptTokenAppendDecision =
  | {
      readonly ok: true;
      readonly allowed: true;
      readonly targetKind: 'candidate-note';
      readonly attemptId: string;
      readonly vmId: string;
    }
  | { readonly ok: false; readonly reason: AttemptTokenAppendRefusalReason };

const SEALED_DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const POLLUTING_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];
const REQUIRED_KEYS: readonly string[] = ['sealedDigest', 'gateExit', 'vmId', 'attemptId'];
const OPTIONAL_KEYS: readonly string[] = ['expectedSealedDigest'];

const RECEIPT_SNAPSHOT_LIMITS = {
  maxDepth: 2,
  maxKeys: 8,
  maxArrayLength: 0,
  maxNodes: 16,
  maxStringLength: 256,
} as const;

const TOKEN_SNAPSHOT_LIMITS = {
  maxDepth: 3,
  maxKeys: 8,
  maxArrayLength: 16,
  maxNodes: 64,
  maxStringLength: 256,
} as const;

/**
 * O(1): the bounded snapshot (`maxKeys: 8`, `maxNodes: 16`) plus a fixed
 * number of per-field checks — no input-size-dependent work.
 */
function isValidId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= 128 &&
    ID_PATTERN.test(value) &&
    !containsSecretShape(value)
  );
}

/**
 * O(1): `Number.isSafeInteger`, two comparisons and one `Object.is` — the
 * `safe integer` check rejects `NaN`, `Infinity` and non-numbers outright.
 */
function isValidGateExit(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    !Object.is(value, -0) &&
    value >= 0 &&
    value <= 255
  );
}

/**
 * O(1): the field's path prefix is compared against a fixed list of known
 * prefixes, so the whole walk costs at most one comparison per known field.
 */
function mapReceiptSnapshotReason(reason: unknown, path: string | null): MintGateReceiptRefusalReason {
  // The snapshot reason itself is only carried for the debug-free mapping
  // above; no reason text is ever echoed.
  void reason;
  if (path === null) {
    return 'invalid-input';
  }
  for (const field of ['sealedDigest', 'expectedSealedDigest'] as const) {
    if (path === field || path.startsWith(`${field}.`)) {
      return 'invalid-sealed-digest';
    }
  }
  if (path === 'gateExit' || path.startsWith('gateExit.')) {
    return 'invalid-gate-exit';
  }
  if (path === 'vmId' || path.startsWith('vmId.')) {
    return 'invalid-vm-id';
  }
  if (path === 'attemptId' || path.startsWith('attemptId.')) {
    return 'invalid-attempt-id';
  }
  return 'invalid-input';
}

/**
 * Mint a verification receipt host-side from a fresh VM's exit status.
 *
 * Cost: bounded by the snapshot limits (`maxKeys: 8`, `maxNodes: 16`,
 * `maxArrayLength: 0`, `maxStringLength: 256`) plus `O(1)` per-field
 * validation — every check reads at most one own key once, so the whole
 * function is `O(1)` in any input the snapshot accepts. `maxStringLength:
 * 256` means a 129-char `vmId` or `attemptId` still passes the snapshot and
 * is refused with `invalid-vm-id` / `invalid-attempt-id` rather than
 * `invalid-input`; a string longer than 256 at one of those paths is refused
 * by the snapshot and mapped by `snap.path`.
 *
 * Never throws; every failure is a typed refusal and no rejected value is
 * ever echoed back. Reads input only through the snapshot copy, so no getter
 * and no Proxy `get` trap ever runs.
 */
export function mintGateReceiptFromVmExit(input: unknown, isProxy: IsProxy): MintGateReceiptResult {
  const snap = snapshotPlainData(input, isProxy, RECEIPT_SNAPSHOT_LIMITS);
  if (!snap.ok) {
    return { ok: false, reason: mapReceiptSnapshotReason(snap.reason, snap.path) };
  }

  // The snapshot accepts primitives and arrays at the root: the minted
  // receipt input must be a plain non-array, non-null object.
  const root = snap.value;
  if (typeof root !== 'object' || root === null || Array.isArray(root)) {
    return { ok: false, reason: 'invalid-input' };
  }
  const fields = root as Record<string, unknown>;

  // A copied own `__proto__` key is data, not the prototype, but a
  // prototype-polluting key is never accepted as input.
  const ALLOWED_KEYS: readonly string[] = [...REQUIRED_KEYS, ...OPTIONAL_KEYS];
  for (const key of Reflect.ownKeys(fields)) {
    if (typeof key !== 'string' || POLLUTING_KEYS.includes(key) || !ALLOWED_KEYS.includes(key)) {
      return { ok: false, reason: 'invalid-input' };
    }
  }

  // Required keys with their field-specific reason for a missing key.
  for (const key of REQUIRED_KEYS) {
    if (!Object.hasOwn(fields, key)) {
      return { ok: false, reason: mapMissingKey(key) };
    }
  }

  // Optional key read by exact-key check when absent, never as `undefined`.
  const hasExpectedDigest = Object.hasOwn(fields, 'expectedSealedDigest');

  const sealedDigest = fields.sealedDigest;
  if (typeof sealedDigest !== 'string' || !SEALED_DIGEST_PATTERN.test(sealedDigest)) {
    return { ok: false, reason: 'invalid-sealed-digest' };
  }

  if (hasExpectedDigest) {
    const expected = fields.expectedSealedDigest;
    if (typeof expected !== 'string' || !SEALED_DIGEST_PATTERN.test(expected)) {
      return { ok: false, reason: 'invalid-sealed-digest' };
    }
    if (expected !== sealedDigest) {
      return { ok: false, reason: 'digest-mismatch' };
    }
  }

  const gateExit = fields.gateExit;
  if (!isValidGateExit(gateExit)) {
    return { ok: false, reason: 'invalid-gate-exit' };
  }

  const vmId = fields.vmId;
  if (!isValidId(vmId)) {
    return { ok: false, reason: 'invalid-vm-id' };
  }

  const attemptId = fields.attemptId;
  if (!isValidId(attemptId)) {
    return { ok: false, reason: 'invalid-attempt-id' };
  }

  return {
    ok: true,
    receipt: {
      attemptId,
      vmId,
      sealedDigest,
      exitCode: gateExit,
      result: gateExit === 0 ? 'pass' : 'fail',
      source: 'fresh-vm-exit',
      authoritative: true,
    },
  };
}

/** O(1): one comparison against the fixed required-key list. */
function mapMissingKey(key: string): MintGateReceiptRefusalReason {
  switch (key) {
    case 'sealedDigest':
      return 'invalid-sealed-digest';
    case 'gateExit':
      return 'invalid-gate-exit';
    case 'vmId':
      return 'invalid-vm-id';
    case 'attemptId':
      return 'invalid-attempt-id';
    default:
      return 'invalid-input';
  }
}

/** O(1): at most one code-unit read per character of the bounded-length scope. */
function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit < 32 || unit === 127) {
      return true;
    }
  }
  return false;
}

/**
 * Decide whether an attempt-scoped token may append a record of the given
 * kind onto the attempt's journal.
 *
 * Negative scope guards: an attempt-scoped token can never append a
 * verification receipt, a usage row or an authorization grant — not through
 * any scope value in `token.scopes`, including forged `'receipt'`,
 * `'usage-row'`, `'grant'`, `'*'` or `AuthorizedActionKind` /
 * `ForgeCredentialPermission` strings. The one allowed attempt-scoped target
 * is `'candidate-note'`, and only when the token's own scopes carry it.
 *
 * Cost: `O(1)` for `targetKind`, then bounded by the snapshot limits
 * (`maxKeys: 8`, `maxNodes: 64`, `maxArrayLength: 16`, `maxStringLength: 256`)
 * plus `O(1)` per-field checks and one pass over the at-most-16 scopes.
 *
 * Never throws; every failure is a typed refusal and no rejected value is
 * ever echoed back. Reads `token` only through the snapshot copy, so no
 * getter and no Proxy `get` trap ever runs.
 */
export function authorizeAttemptTokenAppend(
  token: unknown,
  targetKind: unknown,
  isProxy: IsProxy,
): AttemptTokenAppendDecision {
  if (
    typeof targetKind !== 'string' ||
    !(['receipt', 'usage-row', 'grant', 'candidate-note'] as readonly string[]).includes(targetKind)
  ) {
    return { ok: false, reason: 'invalid-input' };
  }

  const snap = snapshotPlainData(token, isProxy, TOKEN_SNAPSHOT_LIMITS);
  if (!snap.ok) {
    return { ok: false, reason: 'invalid-input' };
  }

  const root = snap.value;
  if (typeof root !== 'object' || root === null || Array.isArray(root)) {
    return { ok: false, reason: 'invalid-input' };
  }
  const fields = root as Record<string, unknown>;

  const EXPECTED_KEYS: readonly string[] = ['kind', 'attemptId', 'vmId', 'scopes'];
  const ownKeys = Reflect.ownKeys(root);
  if (ownKeys.length !== EXPECTED_KEYS.length) {
    return { ok: false, reason: 'invalid-input' };
  }
  for (const key of ownKeys) {
    if (typeof key !== 'string' || !EXPECTED_KEYS.includes(key) || POLLUTING_KEYS.includes(key)) {
      return { ok: false, reason: 'invalid-input' };
    }
  }
  for (const key of EXPECTED_KEYS) {
    if (!Object.hasOwn(fields, key)) {
      return { ok: false, reason: 'invalid-input' };
    }
  }

  if (fields.kind !== 'attempt-scoped') {
    return { ok: false, reason: 'invalid-input' };
  }
  if (!isValidId(fields.attemptId) || !isValidId(fields.vmId)) {
    return { ok: false, reason: 'invalid-input' };
  }

  const scopes = fields.scopes;
  if (!Array.isArray(scopes) || scopes.length > 16) {
    return { ok: false, reason: 'invalid-input' };
  }
  for (const scope of scopes) {
    if (
      typeof scope !== 'string' ||
      scope.length < 1 ||
      scope.length > 128 ||
      containsSecretShape(scope) ||
      hasControlCharacter(scope)
    ) {
      return { ok: false, reason: 'invalid-input' };
    }
  }

  // Negative scope guards: regardless of what scopes the token claims —
  // including the very strings `'receipt'`, `'usage-row'`, `'grant'`, `'*'`
  // or any `AuthorizedActionKind` / `ForgeCredentialPermission` value — an
  // attempt-scoped token can never append these records.
  if (targetKind === 'receipt') {
    return { ok: false, reason: 'attempt-token-cannot-append-receipt' };
  }
  if (targetKind === 'usage-row') {
    return { ok: false, reason: 'attempt-token-cannot-append-usage-row' };
  }
  if (targetKind === 'grant') {
    return { ok: false, reason: 'attempt-token-cannot-append-grant' };
  }

  // `targetKind === 'candidate-note'`: the one allowed attempt-scoped append,
  // and only through the token's own scopes.
  if (!scopes.includes('candidate-note')) {
    return { ok: false, reason: 'missing-candidate-note-scope' };
  }
  return {
    ok: true,
    allowed: true,
    targetKind: 'candidate-note',
    attemptId: fields.attemptId,
    vmId: fields.vmId,
  };
}
