/**
 * MeterReadModel: the pure per-organisation shadow meter read model
 * (FC-10.4). Shadow only: nothing here bills, prices, charges, routes or
 * contacts anything. Pure domain code: no Node built-ins, filesystem,
 * subprocess, network or vendor imports, no clock reads, no I/O, no
 * `console.*`, and nothing throws on hostile input.
 *
 * The model is built over `DailyMeter` aggregates (FC-10.3): one expected
 * organisation, one row per calendar day, sorted ascending by `dayKey`, with
 * checked totals. Hostile-input posture: the whole `days` input is copied
 * ONCE by the shared `snapshotPlainData` guard from `@fleet/shared`, which
 * reads own properties through their descriptors only (no getter, setter or
 * Proxy `get` trap ever runs, and no value can change between check and use)
 * and refuses accessors, non-enumerable and symbol keys, sparse arrays,
 * non-plain prototypes and, with a detector, Proxies; each row is then
 * required to carry exactly its six expected keys, which also refuses
 * `__proto__`, `constructor` and `prototype`. A hostile Proxy trap surfaces
 * as a typed refusal, never a throw; a Proxy that lies consistently in every
 * trap is an accepted residual. Snapshot refusals map onto the module's typed
 * reasons by the failing path (root failures are `invalid-input`, row-level
 * failures `invalid-row` or a field-specific reason). No input value is ever
 * echoed back.
 *
 * Cost bound: the snapshot caps `days` at 1024 rows in O(1) via
 * `maxArrayLength` before any element is walked, then enumerates each row's
 * at most six own keys once, O(rows); beyond the snapshot every check is
 * O(1) per row (string lengths bounded: 63 for `organizationId`, 10 for a
 * day key; safe-integer comparisons), duplicate-day detection is O(1)
 * amortized via a `Set`, the ascending sort is O(N log N), and the totals
 * loop is O(N) with an overflow check before each addition.
 */

import { snapshotPlainData, type IsProxy } from "@fleet/shared";
import type { DailyMeter } from "./daily-meter.js";

/** The upper bound on daily aggregates any single read model accepts. */
export const METER_READ_MODEL_MAX_DAYS = 1024;

/** One frozen daily aggregate row of the read model. */
export type MeterReadModelRow = DailyMeter;

/** The checked totals over all rows of a read model. */
export interface MeterReadModelTotals {
  readonly attempts: number;
  readonly runnerMinutes: number;
  readonly tokens: number;
  readonly modelCostMicros: number;
}

/** The built read model: one organisation, its sorted rows, its totals. */
export interface MeterReadModel {
  readonly organizationId: string;
  readonly rows: readonly MeterReadModelRow[];
  readonly totals: MeterReadModelTotals;
}

/** Every reason `buildMeterReadModel` can refuse. */
export type MeterReadModelRefusalReason =
  | "invalid-input"
  | "invalid-organization-id"
  | "invalid-row"
  | "invalid-day-key"
  | "invalid-metric"
  | "mixed-organization"
  | "duplicate-day"
  | "overflow";

/** The typed result of `buildMeterReadModel`. */
export type MeterReadModelResult =
  | { readonly ok: true; readonly model: MeterReadModel }
  | { readonly ok: false; readonly reason: MeterReadModelRefusalReason };

/** Identifier shape of `organizationId` (local copy; spend-cap's is private). */
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** An exact `YYYY-MM-DD` calendar day with captured year, month and day. */
const DAY_KEY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/** The six own keys every row must carry, no more and no fewer. */
const ROW_KEYS = [
  "organizationId",
  "dayKey",
  "attempts",
  "runnerMinutes",
  "tokens",
  "modelCostMicros",
] as const;

/**
 * Domain-sized snapshot limits for `days`: at most
 * `METER_READ_MODEL_MAX_DAYS` daily aggregates, each a flat record of
 * exactly six primitive fields. `maxDepth` 2 covers root array (0) ->
 * row object (1) -> primitive field (2); `maxNodes` 8192 covers
 * 1 root + 1024 * (1 + 6) = 7169 nodes with headroom; `maxStringLength` 64
 * bounds every string (identifiers are at most 63 characters, a day key
 * exactly 10). Cost bound: the array length check is O(1) before any key
 * walk, then the walk is O(nodes).
 */
const METER_LIMITS = {
  maxDepth: 2,
  maxKeys: 6,
  maxArrayLength: METER_READ_MODEL_MAX_DAYS,
  maxNodes: 8192,
  maxStringLength: 64,
} as const;

/** A detector that detects nothing, used when the caller supplies none. */
const NO_DETECTOR: IsProxy = () => false;

/**
 * Whether `value` is a well-formed organisation identifier. Cost bound:
 * O(1) — one type check, one length bound and one bounded regular-expression
 * match over at most 63 characters.
 */
function isIdentifier(value: unknown): value is string {
  return typeof value === "string" && value.length <= 63 && ID_PATTERN.test(value);
}

/**
 * Whether the captured calendar day exists in that month of that year,
 * including the Gregorian leap-year rule. Cost bound: O(1) — fixed-size
 * arithmetic on three numeric fields.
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
 * Whether `value` is an exact `YYYY-MM-DD` string of length 10 representing
 * a real Gregorian calendar day. Cost bound: O(1) — one type check, one
 * exact-length check, one bounded regular-expression match over exactly 10
 * characters and fixed-size calendar arithmetic.
 */
function isDayKey(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== 10) {
    return false;
  }
  const match = DAY_KEY_PATTERN.exec(value);
  if (match === null) {
    return false;
  }
  return isRealCalendarDay(Number(match[1]), Number(match[2]), Number(match[3]));
}

/**
 * Whether `value` is a non-negative safe integer (a metric count).
 * Cost bound: O(1) — two number checks.
 */
function isUnitCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Checked safe-integer accumulation: refuses (returns `null`) when
 * `acc + value` would leave the safe-integer range, rather than rounding.
 * Cost bound: O(1) — one comparison.
 */
function addSafe(acc: number, value: number): number | null {
  if (acc > Number.MAX_SAFE_INTEGER - value) {
    return null;
  }
  return acc + value;
}

/**
 * Map a snapshot refusal onto this module's typed reasons by the failing
 * path. A root-level failure on `days` (path `null`) is `invalid-input`; a
 * failure at an element (path `[i]`) is `invalid-row`; a failure at a row
 * field maps to that field's reason; any other non-null path is
 * `invalid-row`. Cost bound: O(1) — a bounded number of bounded
 * regular-expression matches on a path of at most 256 characters.
 */
function mapSnapshotPath(path: string | null): MeterReadModelRefusalReason {
  if (path === null) {
    return "invalid-input";
  }
  if (/^\[\d+\]\.organizationId$/.test(path)) {
    return "invalid-organization-id";
  }
  if (/^\[\d+\]\.dayKey$/.test(path)) {
    return "invalid-day-key";
  }
  if (/^\[\d+\]\.(attempts|runnerMinutes|tokens|modelCostMicros)$/.test(path)) {
    return "invalid-metric";
  }
  return "invalid-row";
}

/**
 * Whether a snapshotted value is a plain non-array, non-null object with
 * exactly `expectedKeys` (which also refuses `__proto__`, `constructor` and
 * `prototype`, none of which is expected). Only runs on the frozen snapshot
 * copy, so key checks cannot observe caller state.
 *
 * Cost bound: O(own keys) for the single `Object.keys` enumeration — the
 * minimum any correct extra-key refusal needs — then O(expectedKeys.length).
 */
function hasExactKeys(
  value: unknown,
  expectedKeys: readonly string[],
): value is Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const keys = Object.keys(value);
  if (keys.length !== expectedKeys.length) {
    return false;
  }
  return keys.every((key) => expectedKeys.includes(key));
}

/**
 * Build the shadow meter read model for one expected organisation over its
 * daily aggregates. The input is untrusted: it is copied once through
 * `snapshotPlainData` (getters never run, Proxies are refused with a
 * detector), then every row is validated against its exact key set and
 * field shapes, rows are deduplicated by `dayKey`, sorted ascending, frozen,
 * and their metrics summed with an overflow check before each addition.
 * `days` is capped at `METER_READ_MODEL_MAX_DAYS` (1024) in O(1) by the
 * snapshot's `maxArrayLength` before any element is walked.
 *
 * Cost bound: O(1) for the snapshot's array-length bound, O(rows) for the
 * key walk and the validation loop, each row's work O(1), O(1) amortized
 * duplicate detection, O(N log N) for the sort and O(N) for the totals.
 * Never throws and never echoes input values: every failure is a typed
 * `MeterReadModelResult` refusal.
 */
export function buildMeterReadModel(
  organizationId: unknown,
  days: unknown,
  isProxy?: IsProxy,
): MeterReadModelResult {
  // Validate the expected organisation first, in O(1), before any walk.
  if (!isIdentifier(organizationId)) {
    return { ok: false, reason: "invalid-organization-id" };
  }
  // Snapshot once (cost bound): depth 2 covers root array (0) -> row object
  // (1) -> primitive field (2); maxKeys 6 covers the six row keys;
  // maxArrayLength caps the aggregates at 1024 in O(1) before walking;
  // maxNodes 8192 covers 1 + 1024 * 7 = 7169 nodes with headroom;
  // maxStringLength 64 bounds every string.
  const snapshot = snapshotPlainData(days, isProxy ?? NO_DETECTOR, METER_LIMITS);
  if (!snapshot.ok) {
    return { ok: false, reason: mapSnapshotPath(snapshot.path) };
  }
  const value = snapshot.value;
  if (!Array.isArray(value)) {
    return { ok: false, reason: "invalid-input" };
  }
  if (value.length === 0) {
    const emptyTotals: MeterReadModelTotals = Object.freeze({
      attempts: 0,
      runnerMinutes: 0,
      tokens: 0,
      modelCostMicros: 0,
    });
    return {
      ok: true,
      model: Object.freeze({ organizationId, rows: Object.freeze([]), totals: emptyTotals }),
    };
  }
  const seenDays = new Set<string>();
  const validated: MeterReadModelRow[] = [];
  let totalAttempts = 0;
  let totalRunnerMinutes = 0;
  let totalTokens = 0;
  let totalModelCostMicros = 0;
  for (const row of value) {
    if (!hasExactKeys(row, ROW_KEYS)) {
      return { ok: false, reason: "invalid-row" };
    }
    const { organizationId: rowOrganizationId, dayKey, attempts, runnerMinutes, tokens, modelCostMicros } =
      row as {
        organizationId: unknown;
        dayKey: unknown;
        attempts: unknown;
        runnerMinutes: unknown;
        tokens: unknown;
        modelCostMicros: unknown;
      };
    if (!isIdentifier(rowOrganizationId)) {
      return { ok: false, reason: "invalid-organization-id" };
    }
    if (rowOrganizationId !== organizationId) {
      return { ok: false, reason: "mixed-organization" };
    }
    if (!isDayKey(dayKey)) {
      return { ok: false, reason: "invalid-day-key" };
    }
    if (
      !isUnitCount(attempts) ||
      !isUnitCount(runnerMinutes) ||
      !isUnitCount(tokens) ||
      !isUnitCount(modelCostMicros)
    ) {
      return { ok: false, reason: "invalid-metric" };
    }
    if (seenDays.has(dayKey)) {
      return { ok: false, reason: "duplicate-day" };
    }
    seenDays.add(dayKey);
    const nextAttempts = addSafe(totalAttempts, attempts);
    if (nextAttempts === null) {
      return { ok: false, reason: "overflow" };
    }
    const nextRunnerMinutes = addSafe(totalRunnerMinutes, runnerMinutes);
    if (nextRunnerMinutes === null) {
      return { ok: false, reason: "overflow" };
    }
    const nextTokens = addSafe(totalTokens, tokens);
    if (nextTokens === null) {
      return { ok: false, reason: "overflow" };
    }
    const nextModelCostMicros = addSafe(totalModelCostMicros, modelCostMicros);
    if (nextModelCostMicros === null) {
      return { ok: false, reason: "overflow" };
    }
    totalAttempts = nextAttempts;
    totalRunnerMinutes = nextRunnerMinutes;
    totalTokens = nextTokens;
    totalModelCostMicros = nextModelCostMicros;
    validated.push(
      Object.freeze({
        organizationId: rowOrganizationId,
        dayKey,
        attempts,
        runnerMinutes,
        tokens,
        modelCostMicros,
      }),
    );
  }
  // Bytewise ascending sort on `YYYY-MM-DD`: the fixed-width zero-padded
  // fields make lexicographic order equal chronological order. Cost bound:
  // O(N log N) comparisons over exactly 10 characters each.
  validated.sort((a, b) => (a.dayKey < b.dayKey ? -1 : a.dayKey > b.dayKey ? 1 : 0));
  const totals: MeterReadModelTotals = Object.freeze({
    attempts: totalAttempts,
    runnerMinutes: totalRunnerMinutes,
    tokens: totalTokens,
    modelCostMicros: totalModelCostMicros,
  });
  return {
    ok: true,
    model: Object.freeze({
      organizationId,
      rows: Object.freeze(validated),
      totals,
    }),
  };
}
