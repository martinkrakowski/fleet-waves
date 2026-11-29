/**
 * Pure outside-organisation admission decision (FC3C, hardened by FC3K).
 * Given an organisation id and an admission gate record, decide whether
 * work from outside the default organisation is admitted. Pure domain
 * code: no Node, filesystem, subprocess, network or vendor imports, no
 * clock reads, no port calls — the gate arrives as data and the decision
 * is a pure result.
 *
 * Hostile-input posture: the organisation id and the gate are untrusted.
 * The gate is read exactly once through `snapshotPlainData` from
 * `@fleet/shared`, which refuses null-hostile shapes, accessors (getters
 * never run), Proxies (via the caller-supplied detector), symbol keys,
 * sparse arrays, cycles, oversized strings and non-plain prototypes with
 * a typed refusal. After the snapshot the root is verified to be a
 * non-null non-array plain object and its own keys are screened via
 * `Object.keys` for the exact five canonical keys, so prototype-
 * polluting names, extra, missing, symbol and non-enumerable keys are
 * each refused with a typed reason, never a throw and never a pass.
 * Array elements and field values are read from the frozen snapshot copy
 * only. Proxies are refused through the optional caller-supplied detector
 * (infrastructure passes `node:util`'s `types.isProxy`); when it is omitted
 * the detector defaults to `() => false`, as the shared snapshot module
 * documents, so trusting the detector is the caller's responsibility.
 *
 * The old three-key `{ state, recordedBy, recordedAtIso }` gate record is
 * now intentionally refused as `invalid-gate`: the exact five-key check
 * fails closed on any record that does not carry `entryId` and
 * `blockerReceiptIds`, so a hand-written legacy record cannot open the
 * gate.
 */

import { snapshotPlainData, type IsProxy } from "@fleet/shared";

import {
  DEFAULT_ORGANIZATION_ID,
  ORGANIZATION_ID_PATTERN,
  isZonedIsoDateTime,
} from "./entities/index.js";

/** The admission gate record as it is decided on: five plain data fields. */
export interface AdmissionGateRecord {
  /** `closed` refuses outside work; `open` admits it (for a valid organisation). */
  readonly state: "closed" | "open";
  /** Who recorded the gate state; a non-empty, bounded, trimmed string. */
  readonly recordedBy: string;
  /** When the gate state was recorded; a zoned, calendar-valid ISO-8601 timestamp. */
  readonly recordedAtIso: string;
  /** Which gated entry the work arrives through; a bounded, pattern-matched id. */
  readonly entryId: string;
  /** The blocker receipts justifying an open gate; 1..32 unique bounded ids. */
  readonly blockerReceiptIds: readonly string[];
}

/**
 * The admission decision. Either admitted, or refused with a stable reason:
 * `invalid-organization-id`, `invalid-gate`, `invalid-entry-id`,
 * `invalid-blocker-receipts`, `missing-blocker-receipts`, `gate-closed`,
 * `invalid-gate-state`, `invalid-recorded-by` or `invalid-recorded-at`.
 */
export type AdmissionDecision =
  | { readonly admitted: true }
  | { readonly admitted: false; readonly reason: string };

/** The only own keys an AdmissionGateRecord may carry, in canonical order. */
const GATE_KEYS: readonly string[] = [
  "state",
  "recordedBy",
  "recordedAtIso",
  "entryId",
  "blockerReceiptIds",
];

/** Longest accepted `recordedBy` value. */
const MAX_RECORDED_BY_LENGTH = 256;

/** Longest accepted `entryId` (and per-receipt) value. */
const MAX_ENTRY_ID_LENGTH = 128;

/** Most accepted `blockerReceiptIds` items. */
const MAX_BLOCKER_RECEIPT_IDS = 32;

/** The shape of an `entryId` and of every `blockerReceiptIds` item. */
const GATE_ID_PATTERN = /^[A-Za-z0-9._:-]+$/;

/** Snapshot limits sized to the gate: root -> array -> string items. */
const GATE_LIMITS = Object.freeze({
  maxDepth: 2,
  maxKeys: GATE_KEYS.length,
  maxArrayLength: MAX_BLOCKER_RECEIPT_IDS,
  maxNodes: 64,
  maxStringLength: 4096,
});

/**
 * Map a snapshot refusal path to a decision: a refusal inside the
 * `blockerReceiptIds` branch is `invalid-blocker-receipts`, every other
 * path (root, `state`, `recordedBy`, `recordedAtIso`, `entryId`) is
 * `invalid-gate`. Cost bound: O(1).
 */
function snapshotRefusal(path: string | null): AdmissionDecision {
  if (path === "blockerReceiptIds" || (path !== null && path.startsWith("blockerReceiptIds["))) {
    return { admitted: false, reason: "invalid-blocker-receipts" };
  }
  return { admitted: false, reason: "invalid-gate" };
}

/**
 * Validate an already-snapshotted `entryId` value: a string of 1..128
 * characters matching the gate id pattern. Cost bound: O(1) — a length
 * check before one regex test on a bounded string.
 */
function isValidEntryId(value: unknown): value is string {
  return (
    typeof value === "string"
    && value.length >= 1
    && value.length <= MAX_ENTRY_ID_LENGTH
    && GATE_ID_PATTERN.test(value)
  );
}

/**
 * Validate an already-snapshotted `blockerReceiptIds` value: a dense array
 * of at most 32 items, every item a 1..128-character gate id, no
 * duplicates. The value is the frozen, accessor-free, dense copy that
 * `snapshotPlainData` produced (it has already refused getters, holes,
 * Proxies and hidden keys), so indexed reads cannot run caller code; no
 * iterator is ever used. Cost bound: O(1) - an indexed pass of at most 32
 * items against one duplicate set.
 */
function readBlockerReceiptIds(value: unknown): readonly string[] | null {
  if (!Array.isArray(value) || value.length > MAX_BLOCKER_RECEIPT_IDS) {
    return null;
  }
  const items = value as readonly unknown[];
  const seen = new Set<string>();
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (!isValidEntryId(item) || seen.has(item)) {
      return null;
    }
    seen.add(item);
  }
  return items as readonly string[];
}

/**
 * Decide outside-organisation admission. Pure.
 *
 * Cost bound: O(own keys), one enumeration — the key
 * enumeration (inside `snapshotPlainData`, then the 5-key check on its copy), which must
 * walk every own key and allocate one array of length N before an
 * oversized key set can be refused. That enumeration is irreducible:
 * extra, symbol, non-enumerable and prototype-polluting own keys are
 * visible only through it. After it, everything is bounded: a fixed
 * 5-key read pass, three bounded field checks, one id-pattern test
 * and an indexed array pass of at most `MAX_BLOCKER_RECEIPT_IDS`
 * (32) items. Getters and iterators are never run.
 *
 * The default organisation is always admitted, even against a closed
 * gate: this decision is about outside tenants, and the retired default
 * organisation's `acceptsNewWork` state is not decided here. The gate is
 * not inspected at all for the default organisation.
 *
 * `isProxy` is an optional third positional parameter (never an options
 * field) that defaults to `() => false`, so two-argument callers keep
 * working; infrastructure callers pass `types.isProxy`.
 */
export function decideOutsideTenantAdmission(
  organizationId: unknown,
  gate: unknown,
  isProxy?: IsProxy,
): AdmissionDecision {
  if (
    typeof organizationId !== "string" ||
    organizationId.length === 0 ||
    organizationId.length > 64 ||
    !ORGANIZATION_ID_PATTERN.test(organizationId)
  ) {
    return { admitted: false, reason: "invalid-organization-id" };
  }
  if (organizationId === DEFAULT_ORGANIZATION_ID) {
    return { admitted: true };
  }
  const snapshot = snapshotPlainData(gate, isProxy ?? (() => false), GATE_LIMITS);
  if (!snapshot.ok) {
    return snapshotRefusal(snapshot.path);
  }
  const snapped = snapshot.value;
  if (typeof snapped !== "object" || snapped === null || Array.isArray(snapped)) {
    return { admitted: false, reason: "invalid-gate" };
  }
  const gateObject = snapped as Record<string, unknown>;
  // The key set must be exactly the five canonical keys: length, string
  // type, pollution and membership are all checked, so a Proxy reporting
  // five unrelated keys while fabricating descriptors is refused. The old
  // three-key `{ state, recordedBy, recordedAtIso }` record fails this
  // exact five-key count and is refused as `invalid-gate` — that is
  // intentional and fails closed: a legacy hand-written record can no
  // longer open the gate.
  const ownKeys = Object.keys(gateObject);
  if (ownKeys.length !== GATE_KEYS.length) {
    return { admitted: false, reason: "invalid-gate" };
  }
  for (const key of ownKeys) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      return { admitted: false, reason: "invalid-gate" };
    }
    if (!GATE_KEYS.includes(key)) {
      return { admitted: false, reason: "invalid-gate" };
    }
  }
  // The snapshot is a frozen own-data copy (accessors, symbol and hidden
  // keys already refused), so plain reads run no caller code.
  const state: unknown = gateObject.state;
  const recordedBy: unknown = gateObject.recordedBy;
  const recordedAtIso: unknown = gateObject.recordedAtIso;
  const entryId: unknown = gateObject.entryId;
  const blockerReceiptIds: unknown = gateObject.blockerReceiptIds;
  // `entryId` and `blockerReceiptIds` are validated before the `state`
  // check, so malformed ids on a closed gate fail with `invalid-entry-id`
  // or `invalid-blocker-receipts` rather than the blunter `gate-closed`.
  if (!isValidEntryId(entryId)) {
    return { admitted: false, reason: "invalid-entry-id" };
  }
  const receipts = readBlockerReceiptIds(blockerReceiptIds);
  if (receipts === null) {
    return { admitted: false, reason: "invalid-blocker-receipts" };
  }
  if (state === "closed") {
    return { admitted: false, reason: "gate-closed" };
  }
  if (state !== "open") {
    return { admitted: false, reason: "invalid-gate-state" };
  }
  if (receipts.length === 0) {
    return { admitted: false, reason: "missing-blocker-receipts" };
  }
  if (typeof recordedBy !== "string" || recordedBy.length > MAX_RECORDED_BY_LENGTH) {
    return { admitted: false, reason: "invalid-recorded-by" };
  }
  if (recordedBy.trim().length === 0) {
    return { admitted: false, reason: "invalid-recorded-by" };
  }
  if (!isZonedIsoDateTime(recordedAtIso)) {
    return { admitted: false, reason: "invalid-recorded-at" };
  }
  return { admitted: true };
}
