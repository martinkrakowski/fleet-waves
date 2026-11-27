/**
 * Tests for the pure forward-only migration planner (FC5B1). Every call passes
 * `types.isProxy` as the required detector except the dedicated invalid-
 * detector test. Cost bound per test: bounded fixtures only, so each call is
 * O(n) or O(n log n) with n <= 4 entries.
 */
import { types } from "node:util";

import { describe, expect, it } from "vitest";

import {
  MIGRATION_ID_PATTERN,
  MAX_MIGRATIONS,
  MAX_SQL_LENGTH,
  checksumOfMigration,
  decideMigrationRun,
  type AppliedMigration,
  type AvailableMigration,
} from "../migration-plan.js";

const isProxy = types.isProxy;

/** Checksum-shaped values are built at runtime, never as literals. */
const CHECKSUM_A = `sha-${"a".repeat(8)}`;
const CHECKSUM_B = `sha-${"b".repeat(8)}`;
const CHECKSUM_C = `sha-${"c".repeat(8)}`;

function applied(id: string, checksum: string, appliedAtIso = "2026-01-02T03:04:05Z"): AppliedMigration {
  return { id, checksum, appliedAtIso };
}

function available(id: string, checksum: string, sql = "SELECT 1"): AvailableMigration {
  return { id, checksum, sql };
}

/** An exact plain-object clone with a plain prototype, for Proxy wrapping. */
function plainClone(value: object): Record<string, unknown> {
  const clone: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    clone[key] = (value as Record<string, unknown>)[key];
  }
  return clone;
}

describe("decideMigrationRun", () => {
  it("returns sorted unapplied migrations for a partial applied history", () => {
    const result = decideMigrationRun(
      [applied("0001_init", CHECKSUM_A)],
      [available("0002_add_column", CHECKSUM_B), available("0001_init", CHECKSUM_A)],
      isProxy,
    );
    if (!result.ok) throw new Error(`expected ok, got ${result.reason}`);
    expect(result.toRun.map((entry) => entry.id)).toEqual(["0002_add_column"]);
  });

  it("returns an empty plan when every available migration is already applied", () => {
    const result = decideMigrationRun(
      [applied("0001_init", CHECKSUM_A), applied("0002_next", CHECKSUM_B)],
      [available("0002_next", CHECKSUM_B), available("0001_init", CHECKSUM_A)],
      isProxy,
    );
    if (!result.ok) throw new Error(`expected ok, got ${result.reason}`);
    expect(result.toRun).toEqual([]);
  });

  it("returns every available migration in id order when nothing is applied", () => {
    const result = decideMigrationRun(
      [],
      [available("0002_next", CHECKSUM_B), available("0001_init", CHECKSUM_A), available("0003_last", CHECKSUM_C)],
      isProxy,
    );
    if (!result.ok) throw new Error(`expected ok, got ${result.reason}`);
    expect(result.toRun.map((entry) => entry.id)).toEqual(["0001_init", "0002_next", "0003_last"]);
  });

  it("refuses missing, non-function, or throwing isProxy detector", () => {
    const appliedInput = [applied("0001_init", CHECKSUM_A)];
    const availableInput = [available("0001_init", CHECKSUM_A)];
    const missing = decideMigrationRun(appliedInput, availableInput, undefined as unknown as typeof isProxy);
    expect(missing).toEqual({ ok: false, reason: "invalid-input", field: "isProxy" });
    const nonFunction = decideMigrationRun(appliedInput, availableInput, "x" as unknown as typeof isProxy);
    expect(nonFunction).toEqual({ ok: false, reason: "invalid-input", field: "isProxy" });
    const throwing = decideMigrationRun(appliedInput, availableInput, () => {
      throw new Error("detector");
    });
    expect(throwing).toEqual({ ok: false, reason: "invalid-input", field: "isProxy" });
  });

  it("refuses non-array, null, undefined, primitive, and array-like inputs", () => {
    for (const bad of [null, undefined, "text", 7, true, { length: 1, 0: applied("0001_init", CHECKSUM_A) }]) {
      expect(decideMigrationRun(bad, [], isProxy)).toEqual({ ok: false, reason: "invalid-input", field: "applied" });
      expect(decideMigrationRun([], bad, isProxy)).toEqual({ ok: false, reason: "invalid-input", field: "available" });
    }
  });

  it("refuses sparse array holes without reading prototypes", () => {
    const sparse: unknown[] = [applied("0001_init", CHECKSUM_A), applied("0002_next", CHECKSUM_B)];
    delete sparse[0];
    expect(decideMigrationRun(sparse, [], isProxy)).toEqual({ ok: false, reason: "invalid-input", field: "applied" });
    const sparseAvailable: unknown[] = [applied("0001_init", CHECKSUM_A), applied("0002_next", CHECKSUM_B)];
    delete sparseAvailable[1];
    expect(decideMigrationRun([], sparseAvailable, isProxy)).toEqual({
      ok: false,
      reason: "invalid-input",
      field: "available",
    });
  });

  it("refuses arrays exceeding 10000 entries", () => {
    const huge: unknown[] = new Array(MAX_MIGRATIONS + 1).fill(applied("0001_init", CHECKSUM_A));
    expect(decideMigrationRun(huge, [], isProxy)).toEqual({ ok: false, reason: "invalid-input", field: "applied" });
    expect(decideMigrationRun([], new Array(MAX_MIGRATIONS + 1).fill(available("0001_init", CHECKSUM_A)), isProxy))
      .toEqual({ ok: false, reason: "invalid-input", field: "available" });
  });

  it("refuses null entries and getters without invoking the getter", () => {
    let getterRan = false;
    const withGetter: Record<string, unknown> = {};
    Object.defineProperty(withGetter, "id", {
      enumerable: true,
      get() {
        getterRan = true;
        return "0001_init";
      },
    });
    Object.defineProperty(withGetter, "checksum", { enumerable: true, value: CHECKSUM_A });
    Object.defineProperty(withGetter, "appliedAtIso", { enumerable: true, value: "2026-01-02T03:04:05Z" });
    for (const bad of [null, "text", 7, withGetter]) {
      expect(decideMigrationRun([bad], [], isProxy)).toEqual({ ok: false, reason: "invalid-input", field: "applied" });
      expect(decideMigrationRun([], [bad], isProxy)).toEqual({ ok: false, reason: "invalid-input", field: "available" });
    }
    expect(getterRan).toBe(false);
  });

  it("refuses hostile Proxy inputs without invoking traps or throwing", () => {
    const entry = applied("0001_init", CHECKSUM_A);
    let trapRan = false;
    const handler: ProxyHandler<object> = {
      get: (target, key, receiver) => {
        trapRan = true;
        return Reflect.get(target, key, receiver);
      },
    };
    const hostileEntry = new Proxy(plainClone(entry), handler);
    const hostileApplied = new Proxy([hostileEntry], handler);
    expect(decideMigrationRun(hostileApplied, [], isProxy)).toEqual({
      ok: false,
      reason: "invalid-input",
      field: "applied",
    });
    expect(trapRan).toBe(false);
    const hostileAvailable = new Proxy([hostileEntry], handler);
    expect(decideMigrationRun([], hostileAvailable, isProxy)).toEqual({
      ok: false,
      reason: "invalid-input",
      field: "available",
    });
  });

  it("refuses prototype-polluting keys and extra keys on entries", () => {
    for (const pollutingKey of ["__proto__", "constructor", "prototype"]) {
      const polluted: Record<string, unknown> = { id: "0001_init", checksum: CHECKSUM_A, appliedAtIso: "2026-01-02T03:04:05Z" };
      Object.defineProperty(polluted, pollutingKey, { enumerable: true, value: "x" });
      expect(decideMigrationRun([polluted], [], isProxy)).toEqual({
        ok: false,
        reason: "invalid-input",
        field: "applied",
      });
    }
    const extra = { id: "0001_init", checksum: CHECKSUM_A, appliedAtIso: "2026-01-02T03:04:05Z", extra: "field" };
    expect(decideMigrationRun([extra], [], isProxy)).toEqual({ ok: false, reason: "invalid-input", field: "applied" });
    const extraAvailable = { id: "0001_init", checksum: CHECKSUM_A, sql: "SELECT 1", extra: "field" };
    expect(decideMigrationRun([], [extraAvailable], isProxy)).toEqual({
      ok: false,
      reason: "invalid-input",
      field: "available",
    });
  });

  it("refuses malformed ids, non-string checksums, and oversized sql", () => {
    expect(MIGRATION_ID_PATTERN.test("0001_init")).toBe(true);
    expect(MIGRATION_ID_PATTERN.test("1_init")).toBe(false);
    expect(MIGRATION_ID_PATTERN.test("0001_INIT")).toBe(false);
    expect(MIGRATION_ID_PATTERN.test("0001_init ".trim() + "!")).toBe(false);
    expect(decideMigrationRun([applied("1_init", CHECKSUM_A)], [], isProxy)).toEqual({
      ok: false,
      reason: "invalid-input",
      field: "applied",
    });
    const badChecksum = applied("0001_init", undefined as unknown as string);
    expect(decideMigrationRun([badChecksum], [], isProxy)).toEqual({
      ok: false,
      reason: "invalid-input",
      field: "applied",
    });
    const longSql = "S".repeat(MAX_SQL_LENGTH + 1);
    expect(decideMigrationRun([], [available("0001_init", CHECKSUM_A, longSql)], isProxy)).toEqual({
      ok: false,
      reason: "invalid-input",
      field: "available",
    });
    expect(MAX_SQL_LENGTH).toBe(200_000);
  });

  it("refuses invalid appliedAtIso timestamps such as non-date strings and impossible calendar dates", () => {
    for (const bad of ["", "not-a-date", "2026-01-02 03:04:05Z", "2026-02-30T00:00:00Z", "2026-01-02T24:00:00Z", "2026-01-02T03:60:00Z", "2026-01-02T03:04:05+99:99", "2026-01-02T03:04:05-25:61", "2026-01-02T03:04:05.123456+99:99", "2026-01-02T03:04:05.123456-25:61"]) {
      expect(decideMigrationRun([applied("0001_init", CHECKSUM_A, bad)], [], isProxy)).toEqual({
        ok: false,
        reason: "invalid-input",
        field: "applied",
      });
    }
    // Fractional seconds with a `Z` suffix have no numeric offset to
    // validate; they must not be refused for parsing fractional digits
    // as an offset hour.
    expect(decideMigrationRun(
      [applied("0001_init", CHECKSUM_A, "2026-01-02T03:04:05.123456Z")],
      [available("0001_init", CHECKSUM_A)],
      isProxy,
    ).ok).toBe(true);
    expect(
      decideMigrationRun([applied("0001_init", CHECKSUM_A, "2026-01-02T03:04:05Z")], [], isProxy).ok,
    ).toBe(false);
  });

  it("refuses duplicate migration ids in applied or available", () => {
    expect(decideMigrationRun(
      [applied("0001_init", CHECKSUM_A), applied("0001_init", CHECKSUM_B)],
      [],
      isProxy,
    )).toEqual({ ok: false, reason: "duplicate-id", id: "0001_init" });
    expect(decideMigrationRun(
      [],
      [available("0001_init", CHECKSUM_A), available("0001_init", CHECKSUM_B)],
      isProxy,
    )).toEqual({ ok: false, reason: "duplicate-id", id: "0001_init" });
  });

  it("refuses applied migration id unknown to available", () => {
    expect(decideMigrationRun(
      [applied("0009_missing", CHECKSUM_A)],
      [available("0001_init", CHECKSUM_A)],
      isProxy,
    )).toEqual({ ok: false, reason: "unknown-applied", id: "0009_missing" });
  });

  it("refuses checksum mismatch between applied and available", () => {
    expect(decideMigrationRun(
      [applied("0001_init", CHECKSUM_A)],
      [available("0001_init", CHECKSUM_B)],
      isProxy,
    )).toEqual({ ok: false, reason: "checksum-mismatch", id: "0001_init" });
  });

  it("refuses unapplied migration sorting before an applied migration", () => {
    expect(decideMigrationRun(
      [applied("0002_next", CHECKSUM_B)],
      [available("0001_init", CHECKSUM_A), available("0002_next", CHECKSUM_B)],
      isProxy,
    )).toEqual({ ok: false, reason: "gap", id: "0001_init" });
  });
});

describe("checksumOfMigration", () => {
  it("returns the digest of the sql text deterministically", () => {
    const digest = (text: string) => `d(${text})`;
    expect(checksumOfMigration("SELECT 1", digest)).toEqual({ ok: true, value: "d(SELECT 1)" });
    expect(checksumOfMigration("SELECT 1", digest)).toEqual(checksumOfMigration("SELECT 1", digest));
    expect(checksumOfMigration("", digest)).toEqual({ ok: true, value: "d()" });
  });

  it("refuses non-string or oversized sql in checksumOfMigration", () => {
    for (const bad of [null, undefined, 7, true, ["SELECT 1"]]) {
      expect(checksumOfMigration(bad, (text: string) => text)).toEqual({
        ok: false,
        reason: "invalid-input",
        field: "sql",
      });
    }
    expect(checksumOfMigration("S".repeat(MAX_SQL_LENGTH + 1), (text: string) => text)).toEqual({
      ok: false,
      reason: "invalid-input",
      field: "sql",
    });
  });

  it("refuses missing, throwing, or empty-returning digest function", () => {
    expect(checksumOfMigration("SELECT 1", undefined as unknown as (text: string) => string)).toEqual({
      ok: false,
      reason: "invalid-input",
      field: "digest",
    });
    expect(checksumOfMigration("SELECT 1", () => {
      throw new Error("digest");
    })).toEqual({ ok: false, reason: "digest-failed", field: "digest" });
    expect(checksumOfMigration("SELECT 1", () => "")).toEqual({
      ok: false,
      reason: "digest-failed",
      field: "digest",
    });
    expect(checksumOfMigration("SELECT 1", () => 7 as unknown as string)).toEqual({
      ok: false,
      reason: "digest-failed",
      field: "digest",
    });
  });
});
