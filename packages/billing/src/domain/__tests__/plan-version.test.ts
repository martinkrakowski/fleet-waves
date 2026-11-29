/**
 * Hostile-input and decision tests for `parsePlanRecord`,
 * `parsePriceVersionRecord` and `decidePriceVersionForInstant` (Plan
 * FC-14.1, structure only). Pure domain: no clock reads, no I/O beyond the
 * one source scan, no figures — versions carry structure only. Every test
 * title states what it asserts and its body proves it; every refusal is a
 * typed reason, never a throw and never an echoed input value.
 */
import { readFileSync } from "node:fs";
import { types } from "node:util";

import { describe, expect, it } from "vitest";

import {
  decidePriceVersionForInstant,
  MAX_UNIT_REFS,
  MAX_VERSIONS,
  parsePlanRecord,
  parsePriceVersionRecord,
} from "../plan-version.js";

const IS_PROXY = (value: unknown) => types.isProxy(value);

function plan(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    planId: "plan-pro",
    name: "Pro",
    limits: { maxConcurrentLanes: 4, monthlyRunnerMinutes: 600 },
    ...overrides,
  };
}

function version(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    priceVersionId: "pv-001",
    planId: "plan-pro",
    effectiveFromIso: "2026-01-01T00:00:00Z",
    supersedesPriceVersionId: null,
    unitRefs: ["unit-loads"],
    ...overrides,
  };
}

/** A linear chain `pv-000` -> ... -> `pv-<n-1>`, one month apart. */
function chain(count: number, unitRefCount = 1): Record<string, unknown>[] {
  const versions: Record<string, unknown>[] = [];
  for (let i = 0; i < count; i += 1) {
    versions.push(
      version({
        priceVersionId: `pv-${String(i).padStart(3, "0")}`,
        effectiveFromIso: `${2026 + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}-01T00:00:00Z`,
        supersedesPriceVersionId: i === 0 ? null : `pv-${String(i - 1).padStart(3, "0")}`,
        unitRefs: Array.from(
          { length: unitRefCount },
          (_, j) => `unit-${String(i * unitRefCount + j).padStart(4, "0")}`,
        ),
      }),
    );
  }
  return versions;
}

describe("parsePlanRecord", () => {
  it("parses a valid plan and freezes the record and its limits", () => {
    const parsed = parsePlanRecord(plan());
    expect(parsed).toEqual({
      ok: true,
      plan: {
        planId: "plan-pro",
        name: "Pro",
        limits: { maxConcurrentLanes: 4, monthlyRunnerMinutes: 600 },
      },
    });
    if (parsed.ok) {
      expect(Object.isFrozen(parsed.plan)).toBe(true);
      expect(Object.isFrozen(parsed.plan.limits)).toBe(true);
    }
  });

  it("refuses extra keys (including a figure key) with unexpected-key", () => {
    expect(parsePlanRecord({ ...plan(), amount: 1 })).toEqual({
      ok: false,
      reason: "unexpected-key",
    });
    expect(parsePlanRecord({ ...plan(), currency: "x" })).toEqual({
      ok: false,
      reason: "unexpected-key",
    });
  });

  it("refuses an excess of keys (100k) with unexpected-key", () => {
    const huge: Record<string, unknown> = plan();
    for (let i = 0; i < 100_000; i += 1) {
      huge[`pad-${String(i).padStart(6, "0")}`] = i;
    }
    expect(parsePlanRecord(huge)).toEqual({ ok: false, reason: "unexpected-key" });
  });

  it("refuses prototype-polluting keys with unexpected-key", () => {
    const polluted: Record<string, unknown> = plan();
    Object.defineProperty(polluted, "__proto__", { value: {}, enumerable: true });
    expect(parsePlanRecord(polluted)).toEqual({ ok: false, reason: "unexpected-key" });
    expect(parsePlanRecord({ ...plan(), constructor: 1 })).toEqual({
      ok: false,
      reason: "unexpected-key",
    });
    expect(parsePlanRecord({ ...plan(), prototype: 1 })).toEqual({
      ok: false,
      reason: "unexpected-key",
    });
  });

  it("refuses an extra key on limits with unexpected-key", () => {
    expect(
      parsePlanRecord(plan({ limits: { maxConcurrentLanes: 1, monthlyRunnerMinutes: 2, extra: 3 } })),
    ).toEqual({ ok: false, reason: "unexpected-key" });
  });

  it("refuses a missing limits key with invalid-input", () => {
    const missing: Record<string, unknown> = plan();
    delete missing.limits;
    expect(parsePlanRecord(missing)).toEqual({ ok: false, reason: "invalid-input" });
  });

  it("refuses null, undefined, primitives, arrays, and array-likes", () => {
    const arrayLike: Record<string, unknown> & { length: number } = {
      0: "plan-pro",
      1: "Pro",
      2: {},
      length: 3,
    };
    for (const hostile of [null, undefined, 42, "plan", true, [], [1], arrayLike]) {
      expect(parsePlanRecord(hostile)).toEqual({ ok: false, reason: "invalid-input" });
    }
  });

  it("refuses a non-plain prototype with invalid-input", () => {
    class NotPlain {}
    expect(parsePlanRecord(new NotPlain())).toEqual({ ok: false, reason: "invalid-input" });
  });

  it("refuses getters without invoking them", () => {
    let reads = 0;
    const watched: Record<string, unknown> = plan();
    Object.defineProperty(watched, "name", {
      enumerable: true,
      get() {
        reads += 1;
        return "Pro";
      },
    });
    expect(parsePlanRecord(watched)).toEqual({ ok: false, reason: "invalid-input" });
    expect(reads).toBe(0);
  });

  it("refuses hostile Proxies and transparent Proxies when the detector is supplied", () => {
    const prototypeTrap = new Proxy(plan(), {
      getPrototypeOf() {
        throw new Error("trap");
      },
    });
    expect(parsePlanRecord(prototypeTrap)).toEqual({ ok: false, reason: "invalid-input" });
    expect(parsePlanRecord(new Proxy(plan(), {}), IS_PROXY)).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    // The same plan without a detector is accepted, proving the refusal is
    // the detector's verdict, not the Proxy shape itself.
    expect(parsePlanRecord(new Proxy(plan(), {})).ok).toBe(true);
  });

  it("refuses non-enumerable keys, symbol keys, and oversized strings", () => {
    const hidden: Record<string, unknown> = plan();
    Object.defineProperty(hidden, "extra", { value: 1, enumerable: false });
    expect(parsePlanRecord(hidden)).toEqual({ ok: false, reason: "invalid-input" });
    const symbolic: Record<string | symbol, unknown> = plan();
    symbolic[Symbol.for("billing-hidden")] = 1;
    expect(parsePlanRecord(symbolic)).toEqual({ ok: false, reason: "invalid-input" });
    expect(parsePlanRecord(plan({ planId: `${"a".repeat(63)}x` }))).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    expect(parsePlanRecord(plan({ name: "x".repeat(129) }))).toEqual({
      ok: false,
      reason: "invalid-input",
    });
  });

  it("refuses non-positive-safe-integer limits and malformed planId or name", () => {
    for (const bad of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "4", null]) {
      expect(
        parsePlanRecord(plan({ limits: { maxConcurrentLanes: bad, monthlyRunnerMinutes: 600 } })),
      ).toEqual({ ok: false, reason: "invalid-input" });
      expect(
        parsePlanRecord(plan({ limits: { maxConcurrentLanes: 4, monthlyRunnerMinutes: bad } })),
      ).toEqual({ ok: false, reason: "invalid-input" });
    }
    expect(parsePlanRecord(plan({ planId: "" }))).toEqual({ ok: false, reason: "invalid-input" });
    expect(parsePlanRecord(plan({ planId: "-bad" }))).toEqual({ ok: false, reason: "invalid-input" });
    expect(parsePlanRecord(plan({ name: "" }))).toEqual({ ok: false, reason: "invalid-input" });
    expect(parsePlanRecord(plan({ name: "   " }))).toEqual({ ok: false, reason: "invalid-input" });
    expect(parsePlanRecord(plan({ name: 42 }))).toEqual({ ok: false, reason: "invalid-input" });
  });
});

describe("parsePriceVersionRecord", () => {
  it("parses a valid version, freezing the record and its unitRefs", () => {
    const parsed = parsePriceVersionRecord(version());
    expect(parsed).toEqual({
      ok: true,
      version: {
        priceVersionId: "pv-001",
        planId: "plan-pro",
        effectiveFromIso: "2026-01-01T00:00:00Z",
        supersedesPriceVersionId: null,
        unitRefs: ["unit-loads"],
      },
    });
    if (parsed.ok) {
      expect(Object.isFrozen(parsed.version)).toBe(true);
      expect(Object.isFrozen(parsed.version.unitRefs)).toBe(true);
    }
  });

  it("refuses extra keys (including a figure key) and an excess of keys with unexpected-key", () => {
    expect(parsePriceVersionRecord({ ...version(), amount: 1 })).toEqual({
      ok: false,
      reason: "unexpected-key",
    });
    expect(parsePriceVersionRecord({ ...version(), currency: "x" })).toEqual({
      ok: false,
      reason: "unexpected-key",
    });
    const huge: Record<string, unknown> = version();
    for (let i = 0; i < 100_000; i += 1) {
      huge[`pad-${String(i).padStart(6, "0")}`] = i;
    }
    expect(parsePriceVersionRecord(huge)).toEqual({ ok: false, reason: "unexpected-key" });
  });

  it("refuses prototype-polluting keys with unexpected-key", () => {
    const polluted: Record<string, unknown> = version();
    Object.defineProperty(polluted, "__proto__", { value: {}, enumerable: true });
    expect(parsePriceVersionRecord(polluted)).toEqual({ ok: false, reason: "unexpected-key" });
    expect(parsePriceVersionRecord({ ...version(), constructor: 1 })).toEqual({
      ok: false,
      reason: "unexpected-key",
    });
    expect(parsePriceVersionRecord({ ...version(), prototype: 1 })).toEqual({
      ok: false,
      reason: "unexpected-key",
    });
  });

  it("refuses null, undefined, primitives, arrays, and array-likes", () => {
    const arrayLike: Record<string, unknown> & { length: number } = {
      0: "pv-001",
      length: 1,
    };
    for (const hostile of [null, undefined, 42, "pv", true, [], arrayLike]) {
      expect(parsePriceVersionRecord(hostile)).toEqual({ ok: false, reason: "invalid-input" });
    }
  });

  it("refuses getters without invoking them", () => {
    let reads = 0;
    const watched: Record<string, unknown> = version();
    Object.defineProperty(watched, "effectiveFromIso", {
      enumerable: true,
      get() {
        reads += 1;
        return "2026-01-01T00:00:00Z";
      },
    });
    expect(parsePriceVersionRecord(watched)).toEqual({ ok: false, reason: "invalid-input" });
    expect(reads).toBe(0);
  });

  it("refuses hostile Proxies and transparent Proxies when the detector is supplied", () => {
    const prototypeTrap = new Proxy(version(), {
      getPrototypeOf() {
        throw new Error("trap");
      },
    });
    expect(parsePriceVersionRecord(prototypeTrap)).toEqual({ ok: false, reason: "invalid-input" });
    expect(parsePriceVersionRecord(new Proxy(version(), {}), IS_PROXY)).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    expect(parsePriceVersionRecord(new Proxy(version(), {})).ok).toBe(true);
  });

  it("refuses missing keys, non-enumerable keys, symbol keys, and oversized strings", () => {
    const missing: Record<string, unknown> = version();
    delete missing.unitRefs;
    expect(parsePriceVersionRecord(missing)).toEqual({ ok: false, reason: "invalid-input" });
    const hidden: Record<string, unknown> = version();
    Object.defineProperty(hidden, "extra", { value: 1, enumerable: false });
    expect(parsePriceVersionRecord(hidden)).toEqual({ ok: false, reason: "invalid-input" });
    const symbolic: Record<string | symbol, unknown> = version();
    symbolic[Symbol.for("billing-hidden")] = 1;
    expect(parsePriceVersionRecord(symbolic)).toEqual({ ok: false, reason: "invalid-input" });
    expect(parsePriceVersionRecord(version({ priceVersionId: `${"a".repeat(63)}x` }))).toEqual({
      ok: false,
      reason: "invalid-input",
    });
  });

  it("refuses invalid effectiveFromIso, sparse unitRefs hole, oversized unitRefs, and malformed unitRefs items", () => {
    expect(parsePriceVersionRecord(version({ effectiveFromIso: "2026-01-01T00:00:00" }))).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    expect(parsePriceVersionRecord(version({ effectiveFromIso: "2026-02-30T00:00:00Z" }))).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    expect(parsePriceVersionRecord(version({ effectiveFromIso: 42 }))).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    const holed: unknown[] = new Array(3);
    holed[0] = "unit-a";
    expect(parsePriceVersionRecord(version({ unitRefs: holed }))).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    expect(
      parsePriceVersionRecord(
        version({ unitRefs: Array.from({ length: MAX_UNIT_REFS + 1 }, (_, i) => `unit-${i}`) }),
      ),
    ).toEqual({ ok: false, reason: "invalid-input" });
    expect(parsePriceVersionRecord(version({ unitRefs: ["unit-a", "BAD"] }))).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    expect(parsePriceVersionRecord(version({ unitRefs: "unit-a" }))).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    expect(parsePriceVersionRecord(version({ supersedesPriceVersionId: 42 }))).toEqual({
      ok: false,
      reason: "invalid-input",
    });
  });
});

describe("calendar and limits boundaries", () => {
  it("accepts a leap-day timestamp and refuses month 00, month 13, day 00 and a non-leap Feb 29", () => {
    for (const ok of ["2024-02-29T00:00:00Z", "2000-02-29T00:00:00Z", "2026-12-31T00:00:00Z"]) {
      expect(parsePriceVersionRecord(version({ effectiveFromIso: ok })).ok).toBe(true);
    }
    for (const bad of [
      "2026-00-10T00:00:00Z",
      "2026-13-10T00:00:00Z",
      "2026-01-00T00:00:00Z",
      "2026-04-31T00:00:00Z",
      "2025-02-29T00:00:00Z",
      "2100-02-29T00:00:00Z",
    ]) {
      expect(parsePriceVersionRecord(version({ effectiveFromIso: bad }))).toEqual({
        ok: false,
        reason: "invalid-input",
      });
    }
  });

  it("refuses fractional seconds finer than a millisecond and accepts up to three digits", () => {
    for (const bad of ["2026-01-01T00:00:00.0009Z", "2026-01-01T00:00:00.0001+00:00", "2026-01-01T00:00:00.Z"]) {
      expect(parsePriceVersionRecord(version({ effectiveFromIso: bad }))).toEqual({
        ok: false,
        reason: "invalid-input",
      });
    }
    for (const ok of ["2026-01-01T00:00:00.5Z", "2026-01-01T00:00:00.123Z"]) {
      expect(parsePriceVersionRecord(version({ effectiveFromIso: ok })).ok).toBe(true);
    }
    expect(decidePriceVersionForInstant([version()], "2026-01-01T00:00:00.0009Z")).toEqual({
      outcome: "refuse",
      reason: "invalid-input",
    });
  });

  it("refuses a limits value that is null, an array or a primitive with invalid-input", () => {
    for (const limits of [null, [], ["a", "b"], "limits", 7]) {
      expect(parsePlanRecord(plan({ limits }))).toEqual({ ok: false, reason: "invalid-input" });
    }
  });
});

describe("decidePriceVersionForInstant", () => {
  it("returns the latest version at or before the instant as in-force", () => {
    const versions = chain(3);
    const decided = decidePriceVersionForInstant(versions, "2026-03-15T12:00:00Z");
    expect(decided).toEqual({
      outcome: "in-force",
      version: {
        ...version({
          priceVersionId: "pv-002",
          effectiveFromIso: "2026-03-01T00:00:00Z",
          supersedesPriceVersionId: "pv-001",
          unitRefs: ["unit-0002"],
        }),
      },
    });
  });

  it("honours explicit offsets: a +01:00 version is in force at the equivalent UTC instant", () => {
    const versions = [
      version({ priceVersionId: "pv-000", effectiveFromIso: "2026-01-01T00:00:00Z" }),
      version({
        priceVersionId: "pv-001",
        supersedesPriceVersionId: "pv-000",
        effectiveFromIso: "2026-02-01T01:00:00+01:00",
      }),
    ];
    expect(decidePriceVersionForInstant(versions, "2026-02-01T00:30:00Z")).toMatchObject({
      outcome: "in-force",
    });
    // The +01:00 version's instant is 2026-02-01T00:00:00Z; before it only
    // the root is in force, and before the root nothing is.
    expect(decidePriceVersionForInstant(versions, "2026-01-31T23:59:00Z")).toMatchObject({
      outcome: "in-force",
    });
    expect(decidePriceVersionForInstant(versions, "2025-12-31T23:59:00Z")).toEqual({
      outcome: "none-in-force",
    });
  });

  it("returns none-in-force when versions is empty or the instant precedes the first version", () => {
    expect(decidePriceVersionForInstant([], "2026-01-01T00:00:00Z")).toEqual({
      outcome: "none-in-force",
    });
    expect(decidePriceVersionForInstant(chain(2), "2025-12-31T23:59:59Z")).toEqual({
      outcome: "none-in-force",
    });
  });

  it("refuses non-array, sparse array hole, enormous length, getter, and Proxy on versions", () => {
    for (const hostile of [null, undefined, 42, "x", { length: 2 }, { 0: version(), length: 1 }]) {
      expect(decidePriceVersionForInstant(hostile, "2026-01-01T00:00:00Z")).toEqual({
        outcome: "refuse",
        reason: "invalid-input",
      });
    }
    const holed: unknown[] = new Array(2);
    holed[0] = version();
    expect(decidePriceVersionForInstant(holed, "2026-01-01T00:00:00Z")).toEqual({
      outcome: "refuse",
      reason: "invalid-input",
    });
    expect(
      decidePriceVersionForInstant(chain(MAX_VERSIONS + 1), "2026-01-01T00:00:00Z"),
    ).toEqual({ outcome: "refuse", reason: "invalid-input" });
    let reads = 0;
    const watched: Record<string, unknown> = version();
    Object.defineProperty(watched, "planId", {
      enumerable: true,
      get() {
        reads += 1;
        return "plan-pro";
      },
    });
    expect(decidePriceVersionForInstant([watched], "2026-01-01T00:00:00Z")).toEqual({
      outcome: "refuse",
      reason: "invalid-input",
    });
    expect(reads).toBe(0);
    expect(
      decidePriceVersionForInstant(new Proxy([version()], {}), "2026-01-01T00:00:00Z", IS_PROXY),
    ).toEqual({ outcome: "refuse", reason: "invalid-input" });
  });

  it("refuses invalid instantIso and propagates element invalid-input refusals", () => {
    for (const bad of [null, undefined, 42, "2026-01-01T00:00:00", "2026-02-30T00:00:00Z"]) {
      expect(decidePriceVersionForInstant([version()], bad)).toEqual({
        outcome: "refuse",
        reason: "invalid-input",
      });
    }
    expect(
      decidePriceVersionForInstant([version({ effectiveFromIso: "not-an-instant" })], "2026-01-01T00:00:00Z"),
    ).toEqual({ outcome: "refuse", reason: "invalid-input" });
  });

  it("refuses element extra keys and element too-many-keys with unexpected-key", () => {
    expect(decidePriceVersionForInstant([{ ...version(), amount: 1 }], "2026-01-01T00:00:00Z")).toEqual(
      { outcome: "refuse", reason: "unexpected-key" },
    );
    const elementTooWide: Record<string, unknown> = version();
    for (let i = 0; i < 10; i += 1) {
      elementTooWide[`pad-${i}`] = i;
    }
    expect(decidePriceVersionForInstant([elementTooWide], "2026-01-01T00:00:00Z")).toEqual({
      outcome: "refuse",
      reason: "unexpected-key",
    });
  });

  it("refuses broken-chain for mixed planId or superseding a missing, already-superseded, or cyclic version", () => {
    expect(
      decidePriceVersionForInstant(
        [version(), version({ priceVersionId: "pv-002", planId: "plan-other" })],
        "2026-01-01T00:00:00Z",
      ),
    ).toEqual({ outcome: "refuse", reason: "broken-chain" });
    expect(
      decidePriceVersionForInstant(
        [version({ supersedesPriceVersionId: "pv-missing" })],
        "2026-01-01T00:00:00Z",
      ),
    ).toEqual({ outcome: "refuse", reason: "broken-chain" });
    // Fork: two versions superseding the same version.
    expect(
      decidePriceVersionForInstant(
        [
          version(),
          version({
            priceVersionId: "pv-002",
            supersedesPriceVersionId: "pv-001",
            effectiveFromIso: "2026-02-01T00:00:00Z",
          }),
          version({
            priceVersionId: "pv-003",
            supersedesPriceVersionId: "pv-001",
            effectiveFromIso: "2026-03-01T00:00:00Z",
          }),
        ],
        "2026-01-01T00:00:00Z",
      ),
    ).toEqual({ outcome: "refuse", reason: "broken-chain" });
    // Duplicate priceVersionId.
    expect(
      decidePriceVersionForInstant([version(), version()], "2026-01-01T00:00:00Z"),
    ).toEqual({ outcome: "refuse", reason: "broken-chain" });
    // Self-supersession.
    expect(
      decidePriceVersionForInstant(
        [version({ supersedesPriceVersionId: "pv-001" })],
        "2026-01-01T00:00:00Z",
      ),
    ).toEqual({ outcome: "refuse", reason: "broken-chain" });
    // Two roots (disconnected chain).
    expect(
      decidePriceVersionForInstant(
        [version(), version({ priceVersionId: "pv-002", effectiveFromIso: "2026-02-01T00:00:00Z" })],
        "2026-01-01T00:00:00Z",
      ),
    ).toEqual({ outcome: "refuse", reason: "broken-chain" });
    // Cycle: two versions superseding each other, no root.
    expect(
      decidePriceVersionForInstant(
        [
          version({ supersedesPriceVersionId: "pv-002", effectiveFromIso: "2026-02-01T00:00:00Z" }),
          version({
            priceVersionId: "pv-002",
            supersedesPriceVersionId: "pv-001",
            effectiveFromIso: "2026-03-01T00:00:00Z",
          }),
        ],
        "2026-01-01T00:00:00Z",
      ),
    ).toEqual({ outcome: "refuse", reason: "broken-chain" });
    // Superseded version not strictly earlier: the successor's instant is
    // strictly before the version it supersedes.
    expect(
      decidePriceVersionForInstant(
        [
          version({ effectiveFromIso: "2026-02-01T00:00:00Z" }),
          version({
            priceVersionId: "pv-002",
            supersedesPriceVersionId: "pv-001",
            effectiveFromIso: "2026-01-15T00:00:00Z",
          }),
        ],
        "2026-03-01T00:00:00Z",
      ),
    ).toEqual({ outcome: "refuse", reason: "broken-chain" });
  });

  it("refuses the same effective instant twice, including equivalent offsets", () => {
    expect(
      decidePriceVersionForInstant(
        [
          version({ effectiveFromIso: "2026-02-01T00:00:00Z" }),
          version({
            priceVersionId: "pv-002",
            supersedesPriceVersionId: "pv-001",
            effectiveFromIso: "2026-02-01T01:00:00+01:00",
          }),
        ],
        "2026-03-01T00:00:00Z",
      ),
    ).toEqual({ outcome: "refuse", reason: "duplicate-effective-instant" });
  });
});

describe("source scan and maximum legal input", () => {
  const SOURCE = readFileSync(new URL("../plan-version.ts", import.meta.url), "utf8");

  it("carries no figure, currency, or symbol-and-digit pattern outside PriceVersionRecord", () => {
    // `PriceVersionRecord` and its derivatives are the only places the word
    // "price" may appear at all, and never followed by a digit; a figure
    // key, a currency name, or a currency symbol followed by digits is
    // refused nowhere in this module because it never appears.
    const stripped = SOURCE.replace(/PriceVersion\w*/g, "");
    expect(/amount/i.test(stripped)).toBe(false);
    expect(/currency/i.test(stripped)).toBe(false);
    expect(/price\d/i.test(stripped)).toBe(false);
    expect(/[$€£¥]\s*\d/.test(stripped)).toBe(false);
  });

  it("accepts a full 256-version chain, each with 32 unitRefs (9729 nodes)", () => {
    const versions = chain(MAX_VERSIONS, 32);
    expect(versions).toHaveLength(MAX_VERSIONS);
    const decided = decidePriceVersionForInstant(versions, "2047-12-01T00:00:00Z");
    expect(decided).toMatchObject({ outcome: "in-force" });
    if (decided.outcome === "in-force") {
      // The 256th version (i = 255) is the last of the chain.
      expect(decided.version.priceVersionId).toBe("pv-255");
      expect(decided.version.unitRefs).toHaveLength(32);
    }
  });

  it("never echoes an input value in a refusal", () => {
    const secret = "Z".repeat(64);
    const results = [
      parsePlanRecord({ ...plan(), planId: secret.slice(0, 63) }),
      parsePriceVersionRecord(version({ priceVersionId: secret.slice(0, 63) })),
      decidePriceVersionForInstant([version()], secret),
    ];
    for (const result of results) {
      expect(JSON.stringify(result)).not.toContain("ZZZZ");
    }
  });
});
