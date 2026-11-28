/**
 * Pure OAuth callback verification decider. Pure domain code: no Node,
 * filesystem, subprocess, network or vendor imports; no clock, no randomness,
 * no cryptographic primitive — the caller supplies `nowIso` and the stored
 * pending-state record, and the code exchange itself happens elsewhere
 * through a port that is not part of this unit.
 *
 * Every untrusted object is read exactly once through `snapshotPlainData`
 * from `@fleet/shared` (getters never run, Proxies are refused through the
 * injected detector), plus `checkSnapshotKeys` from
 * `entities/record-guards.ts` so extra or unknown keys are refused in
 * O(own keys), one enumeration.
 *
 * Refusals never throw and never echo a rejected value, a digest or a
 * provider error string.
 *
 * Cost bounds:
 * - One bounded `snapshotPlainData` pass per untrusted object read.
 * - Every string field is length-checked before its regex: O(1).
 * - The digest comparison runs a fixed 64-iteration XOR loop: O(1) constant
 *   time.
 */

import { snapshotPlainData, type IsProxy } from "@fleet/shared";

import { checkSnapshotKeys, MAX_STRING_LENGTH, ORGANIZATION_ID_PATTERN, compareZonedIsoInstants, isZonedIsoDateTime } from "./entities/record-guards.js";

/** OAuth pending states live at most 10 minutes. */
export const OAUTH_PENDING_STATE_MAX_TTL_MS = 10 * 60 * 1000;

/** A state digest is exactly 64 lowercase hex characters. */
export const OAUTH_STATE_DIGEST_LENGTH = 64;
export const OAUTH_STATE_DIGEST_PATTERN = /^[0-9a-f]{64}$/;

export type OAuthPendingStateRecord = {
  readonly stateDigest: string;
  readonly organizationId: string;
  readonly issuedAtIso: string;
  readonly expiresAtIso: string;
  readonly consumed: boolean;
};

export type OAuthCallbackRefusalReason =
  | "invalid-pending"
  | "state-mismatch"
  | "already-consumed"
  | "expired"
  | "provider-denied"
  | "missing-code"
  | "invalid-input";

export type OAuthPendingStateParseResult =
  | { readonly ok: true; readonly value: OAuthPendingStateRecord }
  | { readonly ok: false; readonly reason: "invalid-pending" };

export type OAuthCallbackDecision =
  | { readonly outcome: "accepted"; readonly organizationId: string }
  | { readonly outcome: "refused"; readonly reason: OAuthCallbackRefusalReason };

const INVALID_PENDING: OAuthPendingStateParseResult = { ok: false, reason: "invalid-pending" };

/** At most this many characters before any timestamp is regex-tested. */
const MAX_ISO_LENGTH = 64;

const PENDING_KEYS: ReadonlySet<string> = new Set([
  "stateDigest",
  "organizationId",
  "issuedAtIso",
  "expiresAtIso",
  "consumed",
]);

const CALLBACK_INPUT_KEYS: ReadonlySet<string> = new Set([
  "pending",
  "callbackStateDigest",
  "providerError",
  "hasCode",
  "nowIso",
]);

/** Per-record `snapshotPlainData` limits for `parseOAuthPendingState`. */
const RECORD_LIMITS = {
  maxDepth: 1,
  maxKeys: 6,
  maxArrayLength: 0,
  maxNodes: 8,
  maxStringLength: MAX_STRING_LENGTH,
};

/** `snapshotPlainData` limits for the outer `decideOAuthCallback` input. */
const CALLBACK_LIMITS = {
  maxDepth: 2,
  maxKeys: 6,
  maxArrayLength: 0,
  maxNodes: 16,
  maxStringLength: MAX_STRING_LENGTH,
};

/**
 * Resolve the required positional detector: absent or non-function is
 * refused. There is deliberately no default: a detector that detects
 * nothing would let a transparent Proxy around a valid pending record run
 * its reflection traps and be accepted. A detector that throws surfaces
 * through `snapshotPlainData` as `detector-threw` and is refused. Cost
 * bound: O(1).
 */
function resolveDetector(isProxy: unknown): IsProxy | null {
  if (typeof isProxy !== "function") {
    return null;
  }
  return isProxy as IsProxy;
}

/** Exactly 64 lowercase hex characters, length-checked before the regex. O(1). */
function isValidDigest(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length === OAUTH_STATE_DIGEST_LENGTH &&
    OAUTH_STATE_DIGEST_PATTERN.test(value)
  );
}

/** An organization id, length-checked before the regex. O(1). */
function isValidOrganizationId(value: unknown): value is string {
  return typeof value === "string" && value.length <= 63 && ORGANIZATION_ID_PATTERN.test(value);
}

/** A zoned ISO-8601 timestamp, length-checked before the regex. O(1). */
function isValidIso(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_ISO_LENGTH && isZonedIsoDateTime(value);
}

/**
 * Validate the fields of an already-snapshotted pending-state record and its
 * lifetime. Returns null on success, otherwise a fixed check order. Cost
 * bound: O(1) — a fixed number of bounded field checks.
 */
function validatePendingFields(snap: Record<string, unknown>): boolean {
  if (!isValidDigest(snap.stateDigest)) {
    return false;
  }
  if (!isValidOrganizationId(snap.organizationId)) {
    return false;
  }
  if (!isValidIso(snap.issuedAtIso) || !isValidIso(snap.expiresAtIso)) {
    return false;
  }
  if (typeof snap.consumed !== "boolean") {
    return false;
  }
  const issuedMs = Date.parse(snap.issuedAtIso as string);
  const expiresMs = Date.parse(snap.expiresAtIso as string);
  // Date.parse keeps only millisecond precision, so the millisecond delta
  // alone can understate the true lifetime (e.g. issued at ...001999 and
  // expiring at ...001001 of the later second). compareZonedIsoInstants
  // orders the full instants to all nine fractional digits: the lifetime
  // must be strictly positive on the full instants and must not exceed the
  // TTL cap even below one millisecond. Cost: O(1).
  if (compareZonedIsoInstants(snap.expiresAtIso as string, snap.issuedAtIso as string) <= 0) {
    return false;
  }
  const lifetime = expiresMs - issuedMs;
  if (lifetime > OAUTH_PENDING_STATE_MAX_TTL_MS) {
    return false;
  }
  if (lifetime === OAUTH_PENDING_STATE_MAX_TTL_MS) {
    // The millisecond delta is exactly the cap, so the full instants differ
    // by whole milliseconds and compareZonedIsoInstants cannot see a sub-
    // millisecond excess. Compare the fractional-second digits directly:
    // the true lifetime exceeds the cap only when expiresAtIso carries more
    // fractional digits than issuedAtIso. Cost: O(1) — two fixed-width
    // digit extractions on length-bounded strings.
    const subNine = (value: string): string => {
      const match = /\.(\d{1,9})/.exec(value);
      return (match === null ? "" : match[1]).padEnd(9, "0");
    };
    return subNine(snap.expiresAtIso as string) <= subNine(snap.issuedAtIso as string);
  }
  return true;
}

/**
 * Parse one untrusted stored pending-state record. The record is read once
 * through `snapshotPlainData` (getters never run, Proxies are refused via
 * the injected detector — the detector is required and an absent or
 * non-function one is refused), its exact own keys are
 * screened with `checkSnapshotKeys` in one enumeration, and every field is
 * validated before a record is produced. Returns
 * `{ ok: false, reason: "invalid-pending" }` on every hostile or malformed
 * shape, never a throw.
 */
export function parseOAuthPendingState(raw: unknown, isProxy: IsProxy): OAuthPendingStateParseResult {
  // The detector is required: an absent or non-function one must refuse
  // rather than select a detector that detects nothing.
  const detector = resolveDetector(isProxy);
  if (detector === null) {
    return INVALID_PENDING;
  }
  const snapshot = snapshotPlainData(raw, detector, RECORD_LIMITS);
  if (!snapshot.ok) {
    return INVALID_PENDING;
  }
  const snap = snapshot.value;
  if (typeof snap !== "object" || snap === null || Array.isArray(snap)) {
    return INVALID_PENDING;
  }
  const record = snap as Record<string, unknown>;
  if (checkSnapshotKeys(record, PENDING_KEYS) !== null) {
    return INVALID_PENDING;
  }
  for (const key of PENDING_KEYS) {
    if (!Object.hasOwn(record, key)) {
      return INVALID_PENDING;
    }
  }
  if (!validatePendingFields(record)) {
    return INVALID_PENDING;
  }
  return {
    ok: true,
    value: {
      stateDigest: record.stateDigest as string,
      organizationId: record.organizationId as string,
      issuedAtIso: record.issuedAtIso as string,
      expiresAtIso: record.expiresAtIso as string,
      consumed: record.consumed as boolean,
    },
  };
}

/**
 * Validate the callback fields of an already-snapshotted input. Returns null
 * on success, otherwise a fixed check order. Cost bound: O(1).
 */
function validateCallbackFields(snap: Record<string, unknown>): boolean {
  if (!isValidIso(snap.nowIso)) {
    return false;
  }
  if (!isValidDigest(snap.callbackStateDigest)) {
    return false;
  }
  // `undefined` never reaches here: `snapshotPlainData` refuses it as an
  // unsupported type at path `providerError`.
  const providerError: unknown = snap.providerError;
  if (providerError !== null) {
    if (typeof providerError === "string") {
      if (providerError.length > MAX_STRING_LENGTH) {
        return false;
      }
    } else if (typeof providerError !== "boolean") {
      return false;
    }
  }
  if (typeof snap.hasCode !== "boolean") {
    return false;
  }
  return true;
}

/**
 * Decide one OAuth callback in a fixed, documented order:
 *
 * 1. snapshot and validate the outer input and the nested pending record —
 *    any outer failure is `invalid-input`, any `pending` failure is
 *    `invalid-pending`;
 * 2. an already-consumed pending state is `already-consumed`, checked
 *    before expiry or the digest comparison so a consumed state never
 *    reveals whether the digest matched;
 * 3. a callback outside `[issuedAtIso, expiresAtIso)` is `expired`;
 * 4. a constant-time digest comparison — a mismatch is `state-mismatch`;
 * 5. a provider error is `provider-denied` (the error text is never echoed);
 * 6. a missing authorization code is `missing-code`;
 * 7. otherwise the callback is accepted for `pending.organizationId`.
 */
export function decideOAuthCallback(input: unknown, isProxy: IsProxy): OAuthCallbackDecision {
  const detector = resolveDetector(isProxy);
  if (detector === null) {
    return { outcome: "refused", reason: "invalid-input" };
  }
  const snapshot = snapshotPlainData(input, detector, CALLBACK_LIMITS);
  if (!snapshot.ok) {
    // A refusal at the root or on an outer field is `invalid-input`; a
    // refusal at or below `pending` is `invalid-pending`.
    const path = snapshot.path;
    const pendingMapped =
      path === "pending" || (path !== null && path.startsWith("pending."));
    return {
      outcome: "refused",
      reason: pendingMapped ? "invalid-pending" : "invalid-input",
    };
  }
  const snap = snapshot.value;
  if (typeof snap !== "object" || snap === null || Array.isArray(snap)) {
    return { outcome: "refused", reason: "invalid-input" };
  }
  const outer = snap as Record<string, unknown>;
  if (checkSnapshotKeys(outer, CALLBACK_INPUT_KEYS) !== null) {
    return { outcome: "refused", reason: "invalid-input" };
  }
  if (!Object.hasOwn(outer, "pending")) {
    return { outcome: "refused", reason: "invalid-pending" };
  }
  for (const key of CALLBACK_INPUT_KEYS) {
    if (key !== "pending" && !Object.hasOwn(outer, key)) {
      return { outcome: "refused", reason: "invalid-input" };
    }
  }
  if (!validateCallbackFields(outer)) {
    return { outcome: "refused", reason: "invalid-input" };
  }
  const pending = outer.pending as Record<string, unknown>;
  if (typeof pending !== "object" || pending === null || Array.isArray(pending)) {
    return { outcome: "refused", reason: "invalid-pending" };
  }
  if (checkSnapshotKeys(pending, PENDING_KEYS) !== null) {
    return { outcome: "refused", reason: "invalid-pending" };
  }
  for (const key of PENDING_KEYS) {
    if (!Object.hasOwn(pending, key)) {
      return { outcome: "refused", reason: "invalid-pending" };
    }
  }
  if (!validatePendingFields(pending)) {
    return { outcome: "refused", reason: "invalid-pending" };
  }
  if (pending.consumed === true) {
    return { outcome: "refused", reason: "already-consumed" };
  }
  // Date.parse keeps only millisecond precision, so two instants that differ
  // below one millisecond would compare equal and a callback timestamped
  // before issuance could be accepted (e.g. now 12:00:00.001001 vs issued
  // 12:00:00.001999). compareZonedIsoInstants orders the full nine fractional
  // digits, so the window is enforced on the true instants. Cost: O(1) —
  // two Date.parse calls inside it and fixed-width digit comparisons.
  if (
    compareZonedIsoInstants(outer.nowIso as string, pending.issuedAtIso as string) < 0 ||
    compareZonedIsoInstants(outer.nowIso as string, pending.expiresAtIso as string) >= 0
  ) {
    return { outcome: "refused", reason: "expired" };
  }
  // Constant-time comparison: a fixed 64-iteration XOR loop, so the
  // comparison cost never depends on how many leading characters match.
  const presented = outer.callbackStateDigest as string;
  const stored = pending.stateDigest as string;
  let diff = 0;
  for (let i = 0; i < OAUTH_STATE_DIGEST_LENGTH; i += 1) {
    diff |= presented.charCodeAt(i) ^ stored.charCodeAt(i);
  }
  if (diff !== 0) {
    return { outcome: "refused", reason: "state-mismatch" };
  }
  const providerError: unknown = outer.providerError;
  if (
    providerError === true ||
    (typeof providerError === "string" && providerError.length > 0)
  ) {
    return { outcome: "refused", reason: "provider-denied" };
  }
  if ((outer.hasCode as boolean) !== true) {
    return { outcome: "refused", reason: "missing-code" };
  }
  return { outcome: "accepted", organizationId: pending.organizationId as string };
}
