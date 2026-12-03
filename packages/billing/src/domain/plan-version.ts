/**
 * PlanRecord and PriceVersionRecord: pure plan and plan-version value
 * objects with their parsers and the pure `decidePriceVersionForInstant`
 * admission decision (Plan FC-14.1, structure only). Shadow only: nothing
 * here invoices, charges or contacts anything, and there is no payment
 * port of any kind.
 *
 * No monetary figure, denomination symbol or rate appears anywhere in this
 * module: a version carries only identifier, chain and unit reference
 * structure, and any extra key (which is where a figure could be smuggled
 * in) is refused with `unexpected-key`.
 *
 * Hostile-input posture: `parsePlanRecord`, `parsePriceVersionRecord` and
 * `decidePriceVersionForInstant` treat their inputs as untrusted. Every
 * object is copied ONCE by the shared `snapshotPlainData` guard from
 * `@fleet/shared`, which reads own properties through their descriptors
 * only (no getter, setter or Proxy `get` trap ever runs, and no value can
 * change between check and use) and refuses accessors, non-enumerable and
 * symbol keys, sparse arrays, non-plain prototypes and, with a detector,
 * detectable Proxies; the exact-key checks then refuse missing, extra and
 * prototype-polluting keys. Every refusal is a typed reason, never a
 * throw, and no input value is ever echoed into a refusal.
 */

import { snapshotPlainData, type IsProxy } from "@fleet/shared";

/** The concurrent-lane and monthly runner-minute limits a plan grants. */
export interface PlanLimits {
  readonly maxConcurrentLanes: number;
  readonly monthlyRunnerMinutes: number;
}

/** A plan: an identifier, a display name and its two structural limits. */
export interface PlanRecord {
  readonly planId: string;
  readonly name: string;
  readonly limits: PlanLimits;
}

/**
 * One version in a plan's version chain: which plan it belongs to, the
 * instant from which it is effective, which earlier version it supersedes
 * (or `null` for the chain root) and the unit references it names.
 */
export interface PriceVersionRecord {
  readonly priceVersionId: string;
  readonly planId: string;
  readonly effectiveFromIso: string;
  readonly supersedesPriceVersionId: string | null;
  readonly unitRefs: readonly string[];
}

/** Why a parse refused its input. */
export type PlanParseRefusalReason = "invalid-input" | "unexpected-key";

/** The typed result of `parsePlanRecord`. */
export type PlanRecordParse =
  | { readonly ok: true; readonly plan: PlanRecord }
  | { readonly ok: false; readonly reason: PlanParseRefusalReason };

/** The typed result of `parsePriceVersionRecord`. */
export type PriceVersionParse =
  | { readonly ok: true; readonly version: PriceVersionRecord }
  | { readonly ok: false; readonly reason: PlanParseRefusalReason };

/** Why `decidePriceVersionForInstant` refused its input. */
export type PriceVersionDecisionRefusalReason =
  | "invalid-input"
  | "unexpected-key"
  | "broken-chain"
  | "duplicate-effective-instant";

/** Every outcome `decidePriceVersionForInstant` can produce. */
export type PriceVersionDecision =
  | { readonly outcome: "in-force"; readonly version: PriceVersionRecord }
  | { readonly outcome: "none-in-force" }
  | { readonly outcome: "refuse"; readonly reason: PriceVersionDecisionRefusalReason };

/** Longest identifier this module accepts (`planId`, `priceVersionId`,
 * `supersedesPriceVersionId`, each `unitRefs` element). */
export const MAX_ID_LENGTH = 63;

/** Identifier shape shared by every identifier in this module. */
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** Longest `name` this module accepts. */
export const MAX_NAME_LENGTH = 128;

/** Longest string this module will even look at as an ISO timestamp. */
const MAX_ISO_LENGTH = 64;

/** Most elements `unitRefs` may carry. */
export const MAX_UNIT_REFS = 32;

/** Most versions `decidePriceVersionForInstant` will examine. */
export const MAX_VERSIONS = 256;

/** Strict ISO-8601 timestamp with captured calendar and clock fields. */
const ISO_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(?:Z|[+-](\d{2}):(\d{2}))$/;

/** Keys a `PlanRecord` carries, no more and no fewer. */
const PLAN_KEYS = ["planId", "name", "limits"] as const;

/** Keys a `PlanLimits` carries, no more and no fewer. */
const LIMIT_KEYS = ["maxConcurrentLanes", "monthlyRunnerMinutes"] as const;

/** Keys a `PriceVersionRecord` carries, no more and no fewer. */
const VERSION_KEYS = [
  "priceVersionId",
  "planId",
  "effectiveFromIso",
  "supersedesPriceVersionId",
  "unitRefs",
] as const;

/** Keys that must never appear, whatever their value. */
const POLLUTING_KEYS = ["__proto__", "constructor", "prototype"];

/** A detector that detects nothing, used when the caller supplies none. */
const NO_DETECTOR: IsProxy = () => false;

/**
 * A generous key bound used only to reclassify a root key-census refusal:
 * a first snapshot bounded at the expected key count cannot distinguish an
 * object with one extra hidden key (a malformed input) from one with a
 * flood of extra enumerable keys (an unexpected key), because the census
 * refuses both. Re-snapshotting with `RECLASSIFY_MAX_KEYS` lets hidden keys
 * reach their own refusals (`not-enumerable`, `symbol-key`, `accessor`) and
 * lets a genuinely over-wide object fail the census again.
 * Cost bound: O(RECLASSIFY_MAX_KEYS + 1) enumeration, once, and only on
 * the already-refused path — never on a valid input.
 */
const RECLASSIFY_MAX_KEYS = 512;

/**
 * Re-snapshot `raw` with a generous key bound so a key-census refusal can
 * be classified precisely. Cost bound: O(RECLASSIFY_MAX_KEYS + 1), once.
 */
function reclassifySnapshot(
  raw: unknown,
  limits: { maxDepth: number; maxArrayLength: number; maxNodes: number },
  isProxy: IsProxy,
) {
  return snapshotPlainData(raw, isProxy, {
    ...limits,
    maxKeys: RECLASSIFY_MAX_KEYS,
    maxStringLength: 128,
  });
}

/**
 * Whether the captured calendar day exists in that month of that year,
 * including the Gregorian leap-year rule. Cost bound: O(1) — fixed-size
 * arithmetic on at most six two-digit fields.
 */
function isRealCalendarDay(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) {
    return false;
  }
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return day <= daysInMonth;
}

/**
 * Reduce a strict ISO-8601 timestamp to its UTC epoch milliseconds, purely
 * from the string itself: the system clock is never read and parsing never
 * depends on the host `TZ`, because the string must carry `Z` or an
 * explicit numeric offset.
 *
 * Cost bound: O(1) — one type check, one length bound of 64 characters, one
 * bounded regular-expression match over at most 64 characters and one
 * `Date` parse of that bounded string. Non-strings, empty or oversized
 * strings, offset-less strings, rollover dates (`2026-02-30`), out-of-range
 * clock or offset fields and unparseable or `NaN` dates return `null`.
 */
function isoToUtcMs(iso: unknown): number | null {
  if (typeof iso !== "string" || iso.length === 0 || iso.length > MAX_ISO_LENGTH) {
    return null;
  }
  const fields = ISO_TIMESTAMP_PATTERN.exec(iso);
  if (fields === null) {
    return null;
  }
  const [, yearText, monthText, dayText, hourText, minuteText, secondText, offH, offM] = fields;
  if (
    !isRealCalendarDay(Number(yearText), Number(monthText), Number(dayText)) ||
    Number(hourText) > 23 ||
    Number(minuteText) > 59 ||
    Number(secondText) > 59 ||
    Number(offH ?? 0) > 23 ||
    Number(offM ?? 0) > 59
  ) {
    return null;
  }
  const parsed = new Date(iso);
  const ms = parsed.getTime();
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Whether `value` is a well-formed identifier. Cost bound: O(1) — one type
 * check, one length bound and one bounded regular-expression match over at
 * most 63 characters.
 */
function isIdentifier(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_ID_LENGTH && ID_PATTERN.test(value);
}

/**
 * Whether `value` is a positive safe integer (a plan-limit count).
 * Cost bound: O(1) — three number checks.
 */
function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

/**
 * Whether `ownKeys` is exactly `expectedKeys` with no key that pollutes a
 * prototype. The snapshot has already copied the value, so its own keys are
 * plain data; a copied `__proto__` key is an own key like any other and is
 * refused here. Cost bound: O(maxKeys + expectedKeys.length) over the
 * already-bounded key list.
 */
function hasExactKeys(ownKeys: readonly string[], expectedKeys: readonly string[]): boolean {
  if (ownKeys.length !== expectedKeys.length) {
    return false;
  }
  for (const key of ownKeys) {
    if (POLLUTING_KEYS.includes(key) || !expectedKeys.includes(key)) {
      return false;
    }
  }
  return true;
}

/**
 * Whether `value` is a plain record object: neither a primitive, `null`
 * nor an array. Cost bound: O(1) — three checks.
 */
function isPlainRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Classify an exact-key mismatch: `null` when `ownKeys` is exactly
 * `expectedKeys`, `"invalid-input"` when an expected key is missing and
 * `"unexpected-key"` otherwise (an extra or prototype-polluting key).
 * Cost bound: O(maxKeys + expectedKeys.length) over the already-bounded
 * key list.
 */
function checkExactKeys(
  ownKeys: readonly string[],
  expectedKeys: readonly string[],
): PlanParseRefusalReason | null {
  if (hasExactKeys(ownKeys, expectedKeys)) {
    return null;
  }
  return expectedKeys.some((key) => !ownKeys.includes(key)) ? "invalid-input" : "unexpected-key";
}

/**
 * Snapshot `raw` once and classify the snapshot's refusal. The bounded
 * census cannot distinguish an object with one hidden extra key from one
 * with a flood of extra enumerable keys, so when it refuses with
 * `too-many-keys` at one of `reclassifyPaths` (`null` for the root or a
 * named path such as `limits`), the value is re-snapshotted with a
 * generous key bound: hidden keys then reach their own refusals (a
 * malformed input) and only a genuinely over-wide object stays an
 * unexpected key. Any other refusal is a malformed input.
 * Cost bound: O(maxKeys + 1) for the first snapshot plus, only on an
 * already-refused path, O(RECLASSIFY_MAX_KEYS + 1) for the re-snapshot.
 */
function snapshotRecord(
  raw: unknown,
  limits: { maxDepth: number; maxArrayLength: number; maxNodes: number },
  expectedKeyCount: number,
  reclassifyPaths: readonly (string | null)[],
  isProxy?: IsProxy,
): { ok: true; value: unknown } | { ok: false; reason: PlanParseRefusalReason } {
  const detector = isProxy ?? NO_DETECTOR;
  let snapshot = snapshotPlainData(raw, detector, {
    ...limits,
    maxKeys: expectedKeyCount,
    maxStringLength: 128,
  });
  if (!snapshot.ok && snapshot.reason === "too-many-keys" && reclassifyPaths.includes(snapshot.path)) {
    snapshot = reclassifySnapshot(raw, limits, detector);
  }
  if (!snapshot.ok) {
    if (snapshot.reason === "too-many-keys" && reclassifyPaths.includes(snapshot.path)) {
      return { ok: false, reason: "unexpected-key" };
    }
    return { ok: false, reason: "invalid-input" };
  }
  return { ok: true, value: snapshot.value };
}

/**
 * Whether `value` is a usable plan display name: a non-empty string of at
 * most `MAX_NAME_LENGTH` characters with non-whitespace content.
 * Cost bound: O(MAX_NAME_LENGTH) — one bounded trim.
 */
function isValidPlanName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_NAME_LENGTH &&
    value.trim().length > 0
  );
}

/**
 * Whether `value` is an array of at most `MAX_UNIT_REFS` identifiers.
 * The snapshot has already refused sparse arrays, so every element is
 * present. Cost bound: O(MAX_UNIT_REFS) bounded identifier checks.
 */
function areValidUnitRefs(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) && value.length <= MAX_UNIT_REFS && value.every((unitRef) => isIdentifier(unitRef))
  );
}

/**
 * Parse an unknown value into a `PlanRecord`. The value is copied once by
 * `snapshotPlainData` (getters never run, Proxies are refused or bounded),
 * then the top-level and `limits` key sets are required to be exactly the
 * expected keys: any extra key — the only place a figure could hide — is
 * refused with `unexpected-key`, a missing or malformed field with
 * `invalid-input`.
 *
 * Cost bound: O(maxKeys + 1) for the snapshot's bounded enumeration plus
 * O(1) per-field validation (length bounds of 3, 63 and 128 characters and
 * safe-integer checks). Never throws, never echoes input values.
 */
export function parsePlanRecord(raw: unknown, isProxy?: IsProxy): PlanRecordParse {
  const snapshot = snapshotRecord(
    raw,
    { maxDepth: 2, maxArrayLength: 0, maxNodes: 16 },
    PLAN_KEYS.length,
    [null, "limits"],
    isProxy,
  );
  if (!snapshot.ok) {
    return { ok: false, reason: snapshot.reason };
  }
  if (!isPlainRecordObject(snapshot.value)) {
    return { ok: false, reason: "invalid-input" };
  }
  const record = snapshot.value;
  const rootRefusal = checkExactKeys(Object.keys(record), PLAN_KEYS);
  if (rootRefusal !== null) {
    return { ok: false, reason: rootRefusal };
  }
  if (!isPlainRecordObject(record.limits)) {
    return { ok: false, reason: "invalid-input" };
  }
  const limitsRecord = record.limits;
  const limitsRefusal = checkExactKeys(Object.keys(limitsRecord), LIMIT_KEYS);
  if (limitsRefusal !== null) {
    return { ok: false, reason: limitsRefusal };
  }
  const { planId, name } = record;
  if (!isIdentifier(planId) || !isValidPlanName(name)) {
    return { ok: false, reason: "invalid-input" };
  }
  const maxConcurrentLanes = limitsRecord.maxConcurrentLanes;
  const monthlyRunnerMinutes = limitsRecord.monthlyRunnerMinutes;
  if (!isPositiveSafeInteger(maxConcurrentLanes) || !isPositiveSafeInteger(monthlyRunnerMinutes)) {
    return { ok: false, reason: "invalid-input" };
  }
  const limits: PlanLimits = Object.freeze({
    maxConcurrentLanes,
    monthlyRunnerMinutes,
  });
  const plan: PlanRecord = Object.freeze({
    planId,
    name,
    limits,
  });
  return { ok: true, plan };
}

/**
 * Parse an unknown value into a `PriceVersionRecord`. The value is copied
 * once by `snapshotPlainData` (getters never run, Proxies are refused or
 * bounded), then the key set is required to be exactly the expected keys:
 * any extra key — the only place a figure could hide — is refused with
 * `unexpected-key`, a missing or malformed field with `invalid-input`.
 *
 * Cost bound: O(maxKeys + 1) for the snapshot's bounded enumeration, then
 * O(MAX_UNIT_REFS) bounded element validation (identifiers of at most 63
 * characters, an ISO timestamp of at most 64). Never throws, never echoes
 * input values.
 */
export function parsePriceVersionRecord(raw: unknown, isProxy?: IsProxy): PriceVersionParse {
  const snapshot = snapshotRecord(
    raw,
    { maxDepth: 2, maxArrayLength: MAX_UNIT_REFS, maxNodes: 64 },
    VERSION_KEYS.length,
    [null],
    isProxy,
  );
  if (!snapshot.ok) {
    return { ok: false, reason: snapshot.reason };
  }
  if (!isPlainRecordObject(snapshot.value)) {
    return { ok: false, reason: "invalid-input" };
  }
  const record = snapshot.value;
  const keyRefusal = checkExactKeys(Object.keys(record), VERSION_KEYS);
  if (keyRefusal !== null) {
    return { ok: false, reason: keyRefusal };
  }
  const { priceVersionId, planId, effectiveFromIso, supersedesPriceVersionId, unitRefs } = record;
  if (!isIdentifier(priceVersionId) || !isIdentifier(planId)) {
    return { ok: false, reason: "invalid-input" };
  }
  if (isoToUtcMs(effectiveFromIso) === null) {
    return { ok: false, reason: "invalid-input" };
  }
  if (supersedesPriceVersionId !== null && !isIdentifier(supersedesPriceVersionId)) {
    return { ok: false, reason: "invalid-input" };
  }
  if (!areValidUnitRefs(unitRefs)) {
    return { ok: false, reason: "invalid-input" };
  }
  const version: PriceVersionRecord = Object.freeze({
    priceVersionId,
    planId,
    effectiveFromIso: effectiveFromIso as string,
    supersedesPriceVersionId,
    unitRefs: Object.freeze([...unitRefs]),
  });
  return { ok: true, version };
}

/**
 * Parse an unknown value into an array of `PriceVersionRecord`s. The
 * value is copied once by `snapshotPlainData` (getters never run,
 * Proxies are refused or bounded); an element carrying an extra key trips
 * the key census at that element's path (`[12]`) and is refused with
 * `unexpected-key`, every other snapshot failure with `invalid-input`.
 * Each element is then parsed by `parsePriceVersionRecord`.
 * Cost bound: O(1) for the bounded snapshot of at most `MAX_VERSIONS`
 * elements plus one bounded parse per element.
 */
function parseVersionArray(
  versions: unknown,
  isProxy?: IsProxy,
):
  | { ok: true; versions: readonly PriceVersionRecord[] }
  | { ok: false; reason: "invalid-input" | "unexpected-key" } {
  const snapshot = snapshotPlainData(versions, isProxy ?? NO_DETECTOR, {
    maxDepth: 3,
    maxKeys: VERSION_KEYS.length,
    maxArrayLength: MAX_VERSIONS,
    maxNodes: 9729,
    maxStringLength: 128,
  });
  if (!snapshot.ok) {
    // An element object carrying an extra key trips the key census at that
    // element's path (`[12]`); that is an unexpected key. Any other failure
    // — an over-long array, a sparse hole, an accessor, a Proxy — is a
    // malformed input.
    if (
      snapshot.reason === "too-many-keys" &&
      snapshot.path !== null &&
      /^\[\d+\]$/.test(snapshot.path)
    ) {
      return { ok: false, reason: "unexpected-key" };
    }
    return { ok: false, reason: "invalid-input" };
  }
  if (!Array.isArray(snapshot.value)) {
    return { ok: false, reason: "invalid-input" };
  }
  const parsed: PriceVersionRecord[] = [];
  for (const item of snapshot.value) {
    const parsedItem = parsePriceVersionRecord(item, isProxy);
    if (!parsedItem.ok) {
      return { ok: false, reason: parsedItem.reason };
    }
    parsed.push(parsedItem.version);
  }
  return { ok: true, versions: parsed };
}

/**
 * Validate a single chain entry against the chain built so far: the
 * version must share the chain's plan, carry a fresh identifier, not
 * supersede itself, not fork an already-superseded version and carry a
 * fresh effective instant. On success it indexes the version into `byId`
 * and `supersededBy` and records its instant; on failure it returns the
 * typed refusal and mutates nothing further.
 * Cost bound: O(1) — bounded map operations over bounded identifiers.
 */
function validateChainEntry(
  version: PriceVersionRecord,
  index: number,
  planId: string,
  byId: Map<string, number>,
  supersededBy: Map<string, number>,
  instants: Map<number, true>,
): PriceVersionDecisionRefusalReason | null {
  if (version.planId !== planId) {
    return "broken-chain";
  }
  if (byId.has(version.priceVersionId)) {
    return "broken-chain";
  }
  if (version.supersedesPriceVersionId === version.priceVersionId) {
    return "broken-chain";
  }
  const supersededId = version.supersedesPriceVersionId;
  if (supersededId !== null) {
    if (supersededBy.has(supersededId)) {
      return "broken-chain";
    }
    supersededBy.set(supersededId, index);
  }
  // Parsing already validated the timestamp, so this cannot be `null`;
  // the guard keeps the arithmetic total regardless.
  const effectiveMs = isoToUtcMs(version.effectiveFromIso);
  if (effectiveMs === null) {
    return "invalid-input";
  }
  if (instants.has(effectiveMs)) {
    return "duplicate-effective-instant";
  }
  instants.set(effectiveMs, true);
  byId.set(version.priceVersionId, index);
  return null;
}

/**
 * Verify the parsed versions form a single chain: one plan, no duplicate
 * identifiers, no self-supersession, no fork and no duplicate effective
 * instant within the loop, then exactly one root (zero means a cycle,
 * more than one a disconnected chain). On success it returns the index
 * of every version by identifier.
 * Cost bound: O(V) over at most `MAX_VERSIONS` versions, each check over
 * bounded identifiers or safe integers.
 */
function indexAndValidateChain(
  parsed: readonly PriceVersionRecord[],
): { ok: true; byId: Map<string, number> } | { ok: false; reason: PriceVersionDecisionRefusalReason } {
  const planId = parsed[0].planId;
  const byId = new Map<string, number>();
  const supersededBy = new Map<string, number>();
  const instants = new Map<number, true>();
  let roots = 0;
  for (let i = 0; i < parsed.length; i += 1) {
    const refusal = validateChainEntry(parsed[i], i, planId, byId, supersededBy, instants);
    if (refusal !== null) {
      return { ok: false, reason: refusal };
    }
    if (parsed[i].supersedesPriceVersionId === null) {
      roots += 1;
    }
  }
  if (roots !== 1) {
    return { ok: false, reason: "broken-chain" };
  }
  return { ok: true, byId };
}

/**
 * Whether every non-null `supersedesPriceVersionId` resolves to a version
 * in `byId` and takes effect strictly after the version it supersedes.
 * Cost bound: O(V) over at most `MAX_VERSIONS` versions, each over
 * bounded identifiers or safe integers.
 */
function hasValidSupersessionOrder(
  parsed: readonly PriceVersionRecord[],
  byId: ReadonlyMap<string, number>,
): boolean {
  for (const version of parsed) {
    const supersededId = version.supersedesPriceVersionId;
    if (supersededId === null) {
      continue;
    }
    const index = byId.get(supersededId);
    if (index === undefined) {
      return false;
    }
    const supersededMs = isoToUtcMs(parsed[index].effectiveFromIso);
    const ownMs = isoToUtcMs(version.effectiveFromIso);
    if (supersededMs === null || ownMs === null || ownMs <= supersededMs) {
      return false;
    }
  }
  return true;
}

/**
 * The latest version taking effect at or before `instantMs`, or `null`
 * when no version is in force yet. Cost bound: O(V) over at most
 * `MAX_VERSIONS` versions, each a bounded timestamp parse.
 */
function findLatestInForce(
  parsed: readonly PriceVersionRecord[],
  instantMs: number,
): PriceVersionRecord | null {
  let inForce: PriceVersionRecord | null = null;
  let inForceMs = -Infinity;
  for (const version of parsed) {
    // Parsing already validated the timestamp, so this cannot be `null`.
    const effectiveMs = isoToUtcMs(version.effectiveFromIso);
    if (effectiveMs !== null && effectiveMs <= instantMs && effectiveMs > inForceMs) {
      inForce = version;
      inForceMs = effectiveMs;
    }
  }
  return inForce;
}

/**
 * Decide which version of a version chain is in force at `instantIso`.
 *
 * The versions must form one linear chain: a single plan, a single root, no
 * duplicate identifiers, no self-supersession, no fork (two versions
 * superseding the same version), no dangling supersession reference, no
 * cycle, and every version strictly after the one it supersedes. Anything
 * else is refused: `broken-chain` for chain-shape problems,
 * `duplicate-effective-instant` when two versions share an effective
 * instant (even through equivalent offsets), `unexpected-key` for an
 * element carrying extra keys, `invalid-input` otherwise.
 *
 * Cost bound: O(1) for the instant validation, one bounded snapshot of at
 * most `MAX_VERSIONS` elements, one bounded parse per element and O(V)
 * chain checks over at most 256 versions, each over bounded identifiers
 * (63 characters). Never throws, never echoes input values.
 */
export function decidePriceVersionForInstant(
  versions: unknown,
  instantIso: unknown,
  isProxy?: IsProxy,
): PriceVersionDecision {
  // Validate the instant first: one bounded string check is the cheapest
  // refusal available.
  const instantMs = isoToUtcMs(instantIso);
  if (instantMs === null) {
    return { outcome: "refuse", reason: "invalid-input" };
  }
  const array = parseVersionArray(versions, isProxy);
  if (!array.ok) {
    return { outcome: "refuse", reason: array.reason };
  }
  if (array.versions.length === 0) {
    return { outcome: "none-in-force" };
  }
  // O(V) chain verification over at most 256 versions, each comparison
  // over bounded strings or safe integers.
  const indexed = indexAndValidateChain(array.versions);
  if (!indexed.ok) {
    return { outcome: "refuse", reason: indexed.reason };
  }
  if (!hasValidSupersessionOrder(array.versions, indexed.byId)) {
    return { outcome: "refuse", reason: "broken-chain" };
  }
  const inForce = findLatestInForce(array.versions, instantMs);
  if (inForce === null) {
    return { outcome: "none-in-force" };
  }
  return { outcome: "in-force", version: inForce };
}
