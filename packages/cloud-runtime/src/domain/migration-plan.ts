/**
 * Pure, forward-only migration decision (FC5B1). No clock, no I/O, no
 * `node:crypto`: the digest is injected, the calendar check is arithmetic.
 * All untrusted input flows through `@fleet/shared`'s `snapshotPlainData` and
 * `readPlainRecord`, so no getter runs and no Proxy trap runs before the
 * required, caller-supplied detector. Cost bounds are stated per function.
 */

import {
  readPlainRecord,
  snapshotPlainData,
  type IsProxy,
  type PlainRecordSchema,
} from "@fleet/shared";

export type AppliedMigration = {
  readonly id: string;
  readonly checksum: string;
  readonly appliedAtIso: string;
};

export type AvailableMigration = {
  readonly id: string;
  readonly checksum: string;
  readonly sql: string;
};

export type MigrationPlanResult =
  | {
      readonly ok: true;
      readonly toRun: readonly AvailableMigration[];
    }
  | {
      readonly ok: false;
      readonly reason:
        | "invalid-input"
        | "duplicate-id"
        | "unknown-applied"
        | "checksum-mismatch"
        | "gap";
      readonly field?: string;
      readonly id?: string;
    };

export type ChecksumResult =
  | { readonly ok: true; readonly value: string }
  | {
      readonly ok: false;
      readonly reason: "invalid-input" | "digest-failed";
      readonly field: "sql" | "digest";
    };

export const MIGRATION_ID_PATTERN = /^[0-9]{4}_[a-z0-9_]{1,64}$/;
export const MAX_MIGRATIONS = 10_000;
export const MAX_SQL_LENGTH = 200_000;

const ISO_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

const PROTOTYPE_POLLUTING_KEYS: readonly string[] = ["__proto__", "constructor", "prototype"];

const APPLIED_SCHEMA: PlainRecordSchema = {
  id: { kind: "string", maxLength: 70 },
  checksum: { kind: "string", maxLength: 256 },
  appliedAtIso: { kind: "string", maxLength: 64 },
};

const AVAILABLE_SCHEMA: PlainRecordSchema = {
  id: { kind: "string", maxLength: 70 },
  checksum: { kind: "string", maxLength: 256 },
  sql: { kind: "string", maxLength: MAX_SQL_LENGTH },
};

function isRefused(
  snapshot: { ok: false; reason: string; path: string | null },
  field: "applied" | "available",
): MigrationPlanResult {
  if (snapshot.reason === "detector-threw" || snapshot.reason === "invalid-limits"
    || (snapshot.reason === "hostile" && snapshot.path === null)) {
    // Either the detector was not callable or it threw before any object was
    // read (path still null); both are the required-detector refusal.
    return { ok: false, reason: "invalid-input", field: "isProxy" };
  }
  return { ok: false, reason: "invalid-input", field };
}

/** Validates one already-snapshotted entry; cost bound O(|fields|) per entry. */
type EntryCheck =
  | { readonly ok: true; readonly record: Readonly<Record<string, unknown>> }
  | { readonly ok: false; readonly reason: "invalid-input"; readonly field: "applied" | "available" };

function validateEntry(
  entry: unknown,
  schema: PlainRecordSchema,
  field: "applied" | "available",
): EntryCheck {
  const read = readPlainRecord(entry, schema);
  if (!read.ok) {
    return { ok: false, reason: "invalid-input", field };
  }
  // Extra own keys beyond the schema's fields are refused; cost bound
  // O(own keys) <= 3 entries + 3 schema keys per entry.
  const ownKeys = Reflect.ownKeys(entry as object) as string[];
  if (ownKeys.length > Object.keys(schema).length) {
    return { ok: false, reason: "invalid-input", field };
  }
  for (const key of ownKeys) {
    if (typeof key === "symbol" || PROTOTYPE_POLLUTING_KEYS.includes(key)) {
      return { ok: false, reason: "invalid-input", field };
    }
  }
  return { ok: true, record: read.value };
}

/**
 * Strict ISO-8601 calendar validation without reading a clock. Cost bound
 * O(1): one regex plus fixed arithmetic on the parsed components.
 */
function isValidIsoTimestamp(text: string): boolean {
  if (!ISO_TIMESTAMP_PATTERN.test(text)) {
    return false;
  }
  const year = Number(text.slice(0, 4));
  const month = Number(text.slice(5, 7));
  const day = Number(text.slice(8, 10));
  const hour = Number(text.slice(11, 13));
  const minute = Number(text.slice(14, 16));
  const second = Number(text.slice(17, 19));
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) {
    return false;
  }
  // A numeric offset must itself be a valid ISO-8601 offset: hours 00-23
  // and minutes 00-59. "+99:99" passes the regex alone, so the components
  // are validated here too. Only apply this when the timestamp actually
  // ends in a numeric offset — a `Z` suffix (with or without fractional
  // seconds) has none. O(1).
  if (text.charCodeAt(text.length - 6) === 0x2b /* + */ || text.charCodeAt(text.length - 6) === 0x2d /* - */) {
    const offsetHour = Number(text.slice(text.length - 5, text.length - 3));
    const offsetMinute = Number(text.slice(text.length - 2));
    if (offsetHour > 23 || offsetMinute > 59) {
      return false;
    }
  }
  const utc = new Date(Date.UTC(year, month - 1, day));
  return (
    utc.getUTCFullYear() === year
    && utc.getUTCMonth() === month - 1
    && utc.getUTCDate() === day
  );
}

export function checksumOfMigration(sql: unknown, digest: (text: string) => string): ChecksumResult {
  if (typeof sql !== "string") {
    return { ok: false, reason: "invalid-input", field: "sql" };
  }
  // O(1) length bound check; the digest itself is O(|sql|) <= 200_000 chars.
  if (sql.length > MAX_SQL_LENGTH) {
    return { ok: false, reason: "invalid-input", field: "sql" };
  }
  if (typeof digest !== "function") {
    return { ok: false, reason: "invalid-input", field: "digest" };
  }
  try {
    const value = digest(sql);
    if (typeof value !== "string" || value.length === 0) {
      return { ok: false, reason: "digest-failed", field: "digest" };
    }
    return { ok: true, value };
  } catch {
    return { ok: false, reason: "digest-failed", field: "digest" };
  }
}

export function decideMigrationRun(
  applied: unknown,
  available: unknown,
  isProxy: IsProxy,
): MigrationPlanResult {
  // The detector is required and checked FIRST: O(1), no reflection yet.
  if (typeof isProxy !== "function") {
    return { ok: false, reason: "invalid-input", field: "isProxy" };
  }

  // Bounded snapshots: at most MAX_MIGRATIONS entries * 4 nodes + 1 each.
  const appliedSnapshot = snapshotPlainData(applied, isProxy, {
    maxArrayLength: MAX_MIGRATIONS,
    maxStringLength: MAX_SQL_LENGTH,
    maxKeys: 3,
    maxDepth: 4,
    maxNodes: MAX_MIGRATIONS * 4 + 1,
  });
  if (!appliedSnapshot.ok) {
    return isRefused(appliedSnapshot, "applied");
  }
  const availableSnapshot = snapshotPlainData(available, isProxy, {
    maxArrayLength: MAX_MIGRATIONS,
    maxStringLength: MAX_SQL_LENGTH,
    maxKeys: 3,
    maxDepth: 4,
    maxNodes: MAX_MIGRATIONS * 4 + 1,
  });
  if (!availableSnapshot.ok) {
    return isRefused(availableSnapshot, "available");
  }

  if (!Array.isArray(appliedSnapshot.value)) {
    return { ok: false, reason: "invalid-input", field: "applied" };
  }
  if (!Array.isArray(availableSnapshot.value)) {
    return { ok: false, reason: "invalid-input", field: "available" };
  }
  const appliedEntries = appliedSnapshot.value as readonly unknown[];
  const availableEntries = availableSnapshot.value as readonly unknown[];
  if (appliedEntries.length > MAX_MIGRATIONS || availableEntries.length > MAX_MIGRATIONS) {
    return { ok: false, reason: "invalid-input", field: appliedEntries.length > MAX_MIGRATIONS ? "applied" : "available" };
  }

  // O(n) schema + key validation over at most 10_000 entries.
  const appliedById = new Map<string, AppliedMigration>();
  for (const entry of appliedEntries) {
    const checked = validateEntry(entry, APPLIED_SCHEMA, "applied");
    if (!checked.ok) {
      return checked;
    }
    const record = checked.record;
    const id = record.id as string;
    if (!MIGRATION_ID_PATTERN.test(id)) {
      return { ok: false, reason: "invalid-input", field: "applied" };
    }
    const checksum = record.checksum as string;
    if (checksum.length === 0) {
      return { ok: false, reason: "invalid-input", field: "applied" };
    }
    const appliedAtIso = record.appliedAtIso as string;
    if (!isValidIsoTimestamp(appliedAtIso)) {
      return { ok: false, reason: "invalid-input", field: "applied" };
    }
    if (appliedById.has(id)) {
      return { ok: false, reason: "duplicate-id", id };
    }
    appliedById.set(id, { id, checksum, appliedAtIso });
  }

  const availableById = new Map<string, AvailableMigration>();
  for (const entry of availableEntries) {
    const checked = validateEntry(entry, AVAILABLE_SCHEMA, "available");
    if (!checked.ok) {
      return checked;
    }
    const record = checked.record;
    const id = record.id as string;
    if (!MIGRATION_ID_PATTERN.test(id)) {
      return { ok: false, reason: "invalid-input", field: "available" };
    }
    const checksum = record.checksum as string;
    if (checksum.length === 0) {
      return { ok: false, reason: "invalid-input", field: "available" };
    }
    if (availableById.has(id)) {
      return { ok: false, reason: "duplicate-id", id };
    }
    availableById.set(id, { id, checksum, sql: record.sql as string });
  }

  // Forward-only invariants, each O(|applied|) with O(1) map lookups.
  for (const [id, appliedEntry] of appliedById) {
    const candidate = availableById.get(id);
    if (candidate === undefined) {
      return { ok: false, reason: "unknown-applied", id };
    }
    if (candidate.checksum !== appliedEntry.checksum) {
      return { ok: false, reason: "checksum-mismatch", id };
    }
  }

  // O(n log n) sort on at most 10_000 ids; history order is never edited.
  const sortedAvailable = [...availableById.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  // A gap exists when any unapplied id sorts before any applied id.
  if (appliedById.size > 0) {
    const minAppliedId = [...appliedById.keys()].reduce((a, b) => (a < b ? a : b));
    for (const candidate of sortedAvailable) {
      if (appliedById.has(candidate.id)) {
        continue;
      }
      if (candidate.id < minAppliedId) {
        return { ok: false, reason: "gap", id: candidate.id };
      }
    }
  }

  const toRun = sortedAvailable.filter((candidate) => !appliedById.has(candidate.id));
  return { ok: true, toRun };
}
