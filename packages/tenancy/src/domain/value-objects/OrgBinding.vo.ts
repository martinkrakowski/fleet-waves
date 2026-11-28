/**
 * OrgBinding: the opaque, unforgeable binding between a repository instance
 * and one organization. Pure domain code: no Node, filesystem, subprocess,
 * network, clock, randomness or vendor imports; nothing throws on hostile
 * input.
 *
 * A binding can only be created by `bindRepositoryToOrganization`; its
 * organization id is stored in a module-private `WeakMap` keyed by exact
 * object identity, so an object literal, a prototype-forged object or a
 * Proxy wrapping a real binding can never read or impersonate another
 * organisation's binding. The instance itself exposes no own properties,
 * serializes to `{}` and is frozen.
 *
 * Hostile-input posture: every function treats its inputs as untrusted.
 * Untrusted objects are read exactly once through the bounded plain-data
 * snapshot (no getter and no Proxy trap ever runs), prototype-polluting
 * keys, symbol keys and array-likes are refused, and no rejected input,
 * organization id, key name or record field is ever echoed.
 */

import {
  DEFAULT_PLAIN_DATA_LIMITS,
  snapshotPlainData,
  type IsProxy,
} from "@fleet/shared";
import { FORBIDDEN_KEY_SET } from "./Role.vo.js";
import { ORGANIZATION_ID_PATTERN } from "../entities/record-guards.js";

/** The module-private constructor token; only this module holds it. */
const INTERNAL_TOKEN: unique symbol = Symbol("OrgBinding");

/** The private binding store, keyed by exact object identity. O(1) lookup. */
const BOUND_ORG_IDS = new WeakMap<OrgBinding, string>();

/**
 * The opaque binding value object. Not constructible from outside this
 * module: the constructor refuses any caller that does not hold the
 * internal token, including `Object.create(OrgBinding.prototype)` users.
 */
export class OrgBinding {
  public constructor(token: symbol) {
    if (token !== INTERNAL_TOKEN) {
      throw new Error("OrgBinding must be created via bindRepositoryToOrganization");
    }
    Object.freeze(this);
  }
}

/** Why a binding could not be created: the id was not a valid organization id. */
export type BindOrganizationRefusal = { readonly ok: false; readonly reason: "invalid-organization-id" };

/** The result of `bindRepositoryToOrganization`. */
export type BindOrganizationResult =
  | { readonly ok: true; readonly binding: OrgBinding }
  | BindOrganizationRefusal;

/**
 * Create the opaque binding of a repository to one organization. Accepts
 * exactly the same ids as `validateOrganizationRecord`: a string of 1 to 63
 * characters matching `ORGANIZATION_ID_PATTERN`.
 *
 * Cost bound: O(1) — one optional detector call, one bounded string check
 * (length <= 63 before the regex) and one WeakMap write.
 */
export function bindRepositoryToOrganization(
  organizationId: unknown,
  isProxy?: IsProxy,
): BindOrganizationResult {
  if (isProxy !== undefined) {
    let proxied: boolean;
    try {
      proxied = isProxy(organizationId);
    } catch {
      return { ok: false, reason: "invalid-organization-id" };
    }
    if (proxied) {
      return { ok: false, reason: "invalid-organization-id" };
    }
  }
  if (
    typeof organizationId !== "string" ||
    organizationId.length < 1 ||
    organizationId.length > 63 ||
    !ORGANIZATION_ID_PATTERN.test(organizationId)
  ) {
    return { ok: false, reason: "invalid-organization-id" };
  }
  const binding = new OrgBinding(INTERNAL_TOKEN);
  BOUND_ORG_IDS.set(binding, organizationId);
  return { ok: true, binding };
}

/**
 * Read the organization id a binding carries, by exact identity lookup in
 * the module-private store. A forged object, a primitive or a Proxy
 * wrapping a real binding yields `null` (identity differs, and no trap
 * runs because the WeakMap never touches the Proxy's handler for the
 * lookup target itself — the Proxy is simply not a key in the store).
 *
 * Cost bound: O(1) — one optional detector call and one WeakMap lookup.
 */
export function extractBoundOrganizationId(binding: unknown, isProxy?: IsProxy): string | null {
  if (isProxy !== undefined) {
    let proxied: boolean;
    try {
      proxied = isProxy(binding);
    } catch {
      return null;
    }
    if (proxied) {
      return null;
    }
  }
  if (typeof binding !== "object" || binding === null) {
    return null;
  }
  const stored = BOUND_ORG_IDS.get(binding as OrgBinding);
  return stored === undefined ? null : stored;
}

/** Why a record could not be stamped or verified. */
export type OrgRecordRefusalReason = "invalid-binding" | "invalid-record" | "org-mismatch";

/** The result of `stampRecord` and `assertRecordBelongs`. */
export type OrgRecordResult<T> =
  | { readonly ok: true; readonly record: Readonly<T & { readonly organizationId: string }> }
  | { readonly ok: false; readonly reason: OrgRecordRefusalReason };

/**
 * Snapshot untrusted record input exactly once through the bounded
 * plain-data snapshot, then reject anything the snapshot alone does not
 * catch: non-plain-object roots, symbol own keys, prototype-polluting own
 * keys and array-like plain objects at any depth.
 *
 * Cost bound: O(N) for the snapshot walk and copy, bounded by
 * `DEFAULT_PLAIN_DATA_LIMITS` (at most 4096 nodes, depth 16, 1024 items per
 * array, 16384 characters per string). Depth, node count, array length and
 * string length are enforced before the corresponding work; the 128-keys
 * limit is NOT: the snapshot materialises each object's full own-key list
 * before its maxKeys check (the language has no lazy own-key enumeration),
 * so an object carrying far more own keys than the limit costs one O(k)
 * enumeration and one O(k) key array before it is refused as
 * `too-many-keys`. Every per-key step after that enumeration (descriptor
 * read, child snapshot, copy) is bounded by the limits.
 */
function snapshotUntrustedRecord(
  record: unknown,
  isProxy?: IsProxy,
): { readonly ok: true; readonly value: Record<string, unknown> } | { readonly ok: false } {
  const snapshot = snapshotPlainData(record, isProxy ?? (() => false), DEFAULT_PLAIN_DATA_LIMITS);
  if (!snapshot.ok) {
    return { ok: false };
  }
  const value = snapshot.value;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false };
  }
  return rejectHostileNodes(value) ? { ok: false } : { ok: true, value: value as Record<string, unknown> };
}

/**
 * Walk the already-snapshotted (frozen, trap-free) tree and report whether
 * any node is hostile: a nested array, a symbol own key, a key in
 * `FORBIDDEN_KEY_SET`, or an array-like plain object (an own `length`
 * property whose value is a number, which also covers enormous lengths).
 * Bounded by the snapshot's own limits, so O(N) with N <= 4096 nodes.
 */
function rejectHostileNodes(node: unknown): boolean {
  if (Array.isArray(node)) {
    return true;
  }
  if (typeof node !== "object" || node === null) {
    return false;
  }
  const ownKeys = Reflect.ownKeys(node as object);
  for (const key of ownKeys) {
    if (typeof key !== "string" || FORBIDDEN_KEY_SET.has(key)) {
      return true;
    }
    if (key === "length" && typeof (node as Record<string, unknown>)["length"] === "number") {
      return true;
    }
  }
  for (const key of ownKeys) {
    if (rejectHostileNodes((node as Record<PropertyKey, unknown>)[key])) {
      return true;
    }
  }
  return false;
}

/**
 * Validate a present `organizationId` field against the already-resolved
 * bound id. Absent fields are distinguished with `Object.hasOwn`, so an
 * accepted `undefined` value is never read as absent.
 *
 * Cost bound: O(1) — one bounded string check on the field value.
 */
function resolveOrganizationField(
  value: Record<string, unknown>,
  boundOrgId: string,
): { readonly ok: true; readonly present: boolean } | { readonly ok: false; readonly reason: OrgRecordRefusalReason } {
  if (!Object.hasOwn(value, "organizationId")) {
    return { ok: true, present: false };
  }
  const field = value["organizationId"];
  if (
    typeof field !== "string" ||
    field.length < 1 ||
    field.length > 63 ||
    !ORGANIZATION_ID_PATTERN.test(field)
  ) {
    return { ok: false, reason: "invalid-record" };
  }
  if (field !== boundOrgId) {
    return { ok: false, reason: "org-mismatch" };
  }
  return { ok: true, present: true };
}

/**
 * Stamp the bound organization id onto a record for writing. A record that
 * already carries the matching id is accepted unchanged (a frozen copy); a
 * record carrying a different id is refused with `org-mismatch`; a record
 * with an absent id is stamped. The caller's input object is never mutated.
 *
 * Hostile inputs (null, primitives, arrays, sparse arrays, array-likes,
 * enormous lengths, getters, Proxies, prototype-polluting keys at any
 * depth) are refused with `invalid-record` without throwing, invoking a
 * getter or running a Proxy trap. No rejected value is ever echoed.
 *
 * Cost bound: one snapshot walk bounded as `snapshotUntrustedRecord`
 * describes (N <= 4096 nodes walked and copied, plus each object's own-key
 * enumeration) plus O(1) field checks.
 */
export function stampRecord<T extends Record<string, unknown>>(
  binding: unknown,
  record: unknown,
  isProxy?: IsProxy,
): OrgRecordResult<T & { readonly organizationId: string }> {
  // Binding-first: the binding is validated before the record is read, so an
  // invalid binding is never reported as an invalid record.
  const boundOrgId = extractBoundOrganizationId(binding, isProxy);
  if (boundOrgId === null) {
    return { ok: false, reason: "invalid-binding" };
  }
  const snapshot = snapshotUntrustedRecord(record, isProxy);
  if (!snapshot.ok) {
    return { ok: false, reason: "invalid-record" };
  }
  const resolved = resolveOrganizationField(snapshot.value, boundOrgId);
  if (!resolved.ok) {
    return { ok: false, reason: resolved.reason };
  }
  return {
    ok: true,
    record: Object.freeze({
      ...snapshot.value,
      organizationId: boundOrgId,
    }) as T & { readonly organizationId: string },
  };
}

/**
 * Verify that a record belongs to the binding's organization before reading
 * it. Same hostile-input posture as `stampRecord`: a missing or
 * non-matching-format `organizationId` is `invalid-record`, a different
 * organization is `org-mismatch`, and success returns a frozen snapshot
 * copy. No rejected value is ever echoed.
 *
 * Cost bound: one snapshot walk bounded as `snapshotUntrustedRecord`
 * describes (N <= 4096 nodes walked and copied, plus each object's own-key
 * enumeration) plus O(1) field checks.
 */
export function assertRecordBelongs<T extends Record<string, unknown>>(
  binding: unknown,
  record: unknown,
  isProxy?: IsProxy,
): OrgRecordResult<T & { readonly organizationId: string }> {
  // Binding-first: the binding is validated before the record is read, so an
  // invalid binding is never reported as an invalid record.
  const boundOrgId = extractBoundOrganizationId(binding, isProxy);
  if (boundOrgId === null) {
    return { ok: false, reason: "invalid-binding" };
  }
  const snapshot = snapshotUntrustedRecord(record, isProxy);
  if (!snapshot.ok) {
    return { ok: false, reason: "invalid-record" };
  }
  const resolved = resolveOrganizationField(snapshot.value, boundOrgId);
  if (!resolved.ok) {
    return { ok: false, reason: resolved.reason };
  }
  if (!resolved.present) {
    return { ok: false, reason: "invalid-record" };
  }
  return { ok: true, record: Object.freeze({ ...snapshot.value }) as T & { readonly organizationId: string } };
}
