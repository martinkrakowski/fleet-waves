import * as nodeUtil from "node:util";
import { describe, expect, it } from "vitest";

import {
  buildMeterReadModel,
  type MeterReadModelRow,
} from "../meter-read-model.js";

const isProxy = (value: unknown) => nodeUtil.types.isProxy(value);

const ORG = "org-a";

/** One valid daily aggregate row for the expected organisation. */
function row(overrides: Partial<MeterReadModelRow> = {}): MeterReadModelRow {
  return {
    organizationId: ORG,
    dayKey: "2026-01-01",
    attempts: 1,
    runnerMinutes: 10,
    tokens: 100,
    modelCostMicros: 1000,
    ...overrides,
  };
}

describe("buildMeterReadModel", () => {
  it("sums each metric exactly over multiple days and sorts rows ascending by dayKey even when the input is out of order", () => {
    const result = buildMeterReadModel(ORG, [
      row({
        dayKey: "2026-01-03",
        attempts: 3,
        runnerMinutes: 30,
        tokens: 300,
        modelCostMicros: 3000,
      }),
      row({
        dayKey: "2026-01-01",
        attempts: 1,
        runnerMinutes: 10,
        tokens: 100,
        modelCostMicros: 1000,
      }),
      row({
        dayKey: "2026-01-02",
        attempts: 2,
        runnerMinutes: 20,
        tokens: 200,
        modelCostMicros: 2000,
      }),
    ]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.model.organizationId).toBe(ORG);
    expect(result.model.rows.map((r) => r.dayKey)).toEqual([
      "2026-01-01",
      "2026-01-02",
      "2026-01-03",
    ]);
    expect(result.model.totals).toEqual({
      attempts: 6,
      runnerMinutes: 60,
      tokens: 600,
      modelCostMicros: 6000,
    });
  });

  it("accepts a leap day on a leap year and refuses the non-calendar day otherwise", () => {
    expect(buildMeterReadModel(ORG, [row({ dayKey: "2024-02-29" })]).ok).toBe(
      true,
    );
    expect(buildMeterReadModel(ORG, [row({ dayKey: "2026-02-29" })])).toEqual({
      ok: false,
      reason: "invalid-day-key",
    });
  });

  it("applies the century rules to leap days: 2000 and 2400 are leap years, 1900 and 2100 are not", () => {
    expect(buildMeterReadModel(ORG, [row({ dayKey: "2000-02-29" })]).ok).toBe(
      true,
    );
    expect(buildMeterReadModel(ORG, [row({ dayKey: "2400-02-29" })]).ok).toBe(
      true,
    );
    expect(buildMeterReadModel(ORG, [row({ dayKey: "1900-02-29" })])).toEqual({
      ok: false,
      reason: "invalid-day-key",
    });
    expect(buildMeterReadModel(ORG, [row({ dayKey: "2100-02-29" })])).toEqual({
      ok: false,
      reason: "invalid-day-key",
    });
  });

  it("freezes the totals object of a non-empty model", () => {
    const result = buildMeterReadModel(ORG, [row()]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.model.totals).toEqual({
      attempts: 1,
      runnerMinutes: 10,
      tokens: 100,
      modelCostMicros: 1000,
    });
    expect(Object.isFrozen(result.model.totals)).toBe(true);
    expect(Object.isFrozen(result.model)).toBe(true);
  });

  it("refuses a row whose key set has the right size but swaps an expected key for an unexpected one", () => {
    const { attempts, ...rest } = row();
    void attempts;
    expect(buildMeterReadModel(ORG, [{ ...rest, bogus: 1 }])).toEqual({
      ok: false,
      reason: "invalid-row",
    });
  });

  it("maps a getter on a row organizationId to invalid-organization-id without invoking it", () => {
    let reads = 0;
    const watched: Record<string, unknown> = { ...row() };
    Reflect.defineProperty(watched, "organizationId", {
      enumerable: true,
      get() {
        reads += 1;
        return ORG;
      },
    });
    expect(buildMeterReadModel(ORG, [watched])).toEqual({
      ok: false,
      reason: "invalid-organization-id",
    });
    expect(reads).toBe(0);
  });

  it("refuses an organizationId carrying a trailing line terminator, expected or on a row", () => {
    expect(buildMeterReadModel(`${ORG}\n`, [])).toEqual({
      ok: false,
      reason: "invalid-organization-id",
    });
    expect(
      buildMeterReadModel(ORG, [row({ organizationId: `${ORG}\n` })]),
    ).toEqual({
      ok: false,
      reason: "invalid-organization-id",
    });
  });

  it("returns a fully frozen empty model for an empty days array", () => {
    const result = buildMeterReadModel(ORG, []);
    expect(result).toEqual({
      ok: true,
      model: {
        organizationId: ORG,
        rows: [],
        totals: {
          attempts: 0,
          runnerMinutes: 0,
          tokens: 0,
          modelCostMicros: 0,
        },
      },
    });
    if (!result.ok) return;
    expect(Object.isFrozen(result.model)).toBe(true);
    expect(Object.isFrozen(result.model.rows)).toBe(true);
    expect(Object.isFrozen(result.model.totals)).toBe(true);
  });

  it("freezes every returned row and the rows array on success", () => {
    const result = buildMeterReadModel(ORG, [row()]);
    // Assert success first: a constant refusal must fail this test, not skip
    // the frozen-row guarantees via the early return.
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(Object.isFrozen(result.model.rows)).toBe(true);
    for (const frozen of result.model.rows) {
      expect(Object.isFrozen(frozen)).toBe(true);
    }
  });

  it("refuses an invalid expected organizationId in O(1) before any snapshot of days", () => {
    for (const bad of [
      42,
      null,
      undefined,
      "",
      "-org",
      "UPPER",
      "a".repeat(64),
      "a b",
    ]) {
      expect(buildMeterReadModel(bad, [row()])).toEqual({
        ok: false,
        reason: "invalid-organization-id",
      });
    }
    // A hostile days value is never even walked when the id is already invalid.
    let trapRan = 0;
    const hostile = new Proxy(
      {},
      {
        get() {
          trapRan += 1;
          throw new Error("get trap ran");
        },
      },
    );
    expect(buildMeterReadModel("UPPER", hostile)).toEqual({
      ok: false,
      reason: "invalid-organization-id",
    });
    expect(trapRan).toBe(0);
  });

  it("refuses foreign-organization rows", () => {
    expect(
      buildMeterReadModel(ORG, [row({ organizationId: "org-b" })]),
    ).toEqual({
      ok: false,
      reason: "mixed-organization",
    });
  });

  it("refuses duplicate calendar days regardless of position", () => {
    expect(
      buildMeterReadModel(ORG, [
        row(),
        row({ dayKey: "2026-01-01", attempts: 5 }),
      ]),
    ).toEqual({
      ok: false,
      reason: "duplicate-day",
    });
  });

  it("refuses safe-integer sum overflow on each of the four metric totals", () => {
    const MAX = Number.MAX_SAFE_INTEGER;
    for (const field of [
      "attempts",
      "runnerMinutes",
      "tokens",
      "modelCostMicros",
    ] as const) {
      const days = [
        row({ [field]: MAX }),
        row({ [field]: MAX, dayKey: "2026-01-02" }),
      ];
      expect(buildMeterReadModel(ORG, days)).toEqual({
        ok: false,
        reason: "overflow",
      });
    }
  });

  it("refuses null and undefined days", () => {
    expect(buildMeterReadModel(ORG, null)).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    expect(buildMeterReadModel(ORG, undefined)).toEqual({
      ok: false,
      reason: "invalid-input",
    });
  });

  it("refuses wrong primitives for days", () => {
    for (const bad of [42, "days", true]) {
      expect(buildMeterReadModel(ORG, bad)).toEqual({
        ok: false,
        reason: "invalid-input",
      });
    }
  });

  it("refuses non-iterables and array-likes as days", () => {
    expect(buildMeterReadModel(ORG, {})).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    expect(buildMeterReadModel(ORG, { 0: row(), length: 1 })).toEqual({
      ok: false,
      reason: "invalid-input",
    });
  });

  it("refuses non-plain iterables such as a Set as days", () => {
    expect(buildMeterReadModel(ORG, new Set([row()]))).toEqual({
      ok: false,
      reason: "invalid-input",
    });
  });

  it("refuses a sparse array with a hole as invalid-row without invoking anything", () => {
    const sparse: unknown[] = [];
    sparse[1] = row();
    sparse.length = 2;
    expect(buildMeterReadModel(ORG, sparse)).toEqual({
      ok: false,
      reason: "invalid-row",
    });
  });

  it("refuses index getters on days without invoking them", () => {
    let reads = 0;
    const days: unknown[] = [];
    Object.defineProperty(days, 0, {
      enumerable: true,
      get() {
        reads += 1;
        return row();
      },
    });
    expect(buildMeterReadModel(ORG, days)).toEqual({
      ok: false,
      reason: "invalid-row",
    });
    expect(reads).toBe(0);
  });

  it("refuses getters on row fields without invoking them, mapping to the field-specific reason", () => {
    let reads = 0;
    const watched: Record<string, unknown> = { ...row() };
    Reflect.defineProperty(watched, "tokens", {
      enumerable: true,
      get() {
        reads += 1;
        return 100;
      },
    });
    expect(buildMeterReadModel(ORG, [watched])).toEqual({
      ok: false,
      reason: "invalid-metric",
    });
    expect(reads).toBe(0);

    const watchedDay: Record<string, unknown> = { ...row() };
    Reflect.defineProperty(watchedDay, "dayKey", {
      enumerable: true,
      get() {
        reads += 1;
        return "2026-01-01";
      },
    });
    expect(buildMeterReadModel(ORG, [watchedDay])).toEqual({
      ok: false,
      reason: "invalid-day-key",
    });
    expect(reads).toBe(0);
  });

  it("refuses Proxies via the detector and via throwing traps, at root and on a row", () => {
    let trapRan = 0;
    const throwingRoot = new Proxy([row()], {
      getOwnPropertyDescriptor() {
        trapRan += 1;
        throw new Error("getOwnPropertyDescriptor trap ran");
      },
    });
    expect(buildMeterReadModel(ORG, throwingRoot, isProxy)).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    expect(trapRan).toBe(0);
    expect(
      buildMeterReadModel(
        ORG,
        [
          new Proxy(row(), {
            getOwnPropertyDescriptor() {
              throw new Error("trap");
            },
          }),
        ],
        isProxy,
      ),
    ).toEqual({
      ok: false,
      reason: "invalid-row",
    });
    expect(buildMeterReadModel(ORG, [row()], isProxy)).toEqual({
      ok: true,
      model: expect.anything(),
    });
  });

  it("refuses enormous and oversized array lengths in O(1) without walking keys", () => {
    const enormous: unknown[] = [];
    Object.defineProperty(enormous, "length", { value: 1e9 });
    expect(buildMeterReadModel(ORG, enormous)).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    expect(buildMeterReadModel(ORG, new Array(1025).fill(row()))).toEqual({
      ok: false,
      reason: "invalid-input",
    });
  });

  it("refuses prototype-polluting, missing, and extra keys on a row", () => {
    const polluting: Record<string, unknown> = { ...row() };
    // `Reflect.set(row, "__proto__", ...)` goes through `Object.prototype`'s
    // accessor and only re-points the prototype; the polluting key must be an
    // OWN data property, so it is defined directly.
    Reflect.defineProperty(polluting, "__proto__", {
      value: {},
      enumerable: true,
      writable: true,
      configurable: true,
    });
    expect(buildMeterReadModel(ORG, [polluting])).toEqual({
      ok: false,
      reason: "invalid-row",
    });
    const constructorRow: Record<string, unknown> = { ...row() };
    Reflect.set(constructorRow, "constructor", Object);
    expect(buildMeterReadModel(ORG, [constructorRow])).toEqual({
      ok: false,
      reason: "invalid-row",
    });
    const prototypeRow: Record<string, unknown> = { ...row() };
    Reflect.set(prototypeRow, "prototype", {});
    expect(buildMeterReadModel(ORG, [prototypeRow])).toEqual({
      ok: false,
      reason: "invalid-row",
    });
    const { attempts, ...missing } = row();
    void attempts;
    expect(buildMeterReadModel(ORG, [missing])).toEqual({
      ok: false,
      reason: "invalid-row",
    });
    expect(buildMeterReadModel(ORG, [{ ...row(), extra: 1 }])).toEqual({
      ok: false,
      reason: "invalid-row",
    });
  });

  it("refuses a malformed row organizationId", () => {
    for (const bad of [42, null, "", "-org", "UPPER", "a".repeat(64)]) {
      expect(
        buildMeterReadModel(ORG, [row({ organizationId: bad as string })]),
      ).toEqual({
        ok: false,
        reason: "invalid-organization-id",
      });
    }
  });

  it("refuses malformed and non-calendar dayKey values", () => {
    for (const bad of [
      "2026-1-01",
      "20260101",
      "2026-13-01",
      "2026-00-10",
      "2026-02-29",
      42,
      null,
    ]) {
      expect(
        buildMeterReadModel(ORG, [row({ dayKey: bad as string })]),
      ).toEqual({
        ok: false,
        reason: "invalid-day-key",
      });
    }
  });

  it("refuses invalid metric values", () => {
    for (const bad of [
      -1,
      1.5,
      NaN,
      Infinity,
      -Infinity,
      -0,
      Number.MAX_SAFE_INTEGER + 1,
      "5",
      null,
    ]) {
      for (const field of [
        "attempts",
        "runnerMinutes",
        "tokens",
        "modelCostMicros",
      ] as const) {
        expect(
          buildMeterReadModel(ORG, [row({ [field]: bad as number })]),
        ).toEqual({
          ok: false,
          reason: "invalid-metric",
        });
      }
    }
  });

  it("never echoes any input value in a refusal result", () => {
    const secret = "Z".repeat(64);
    const results = [
      buildMeterReadModel(secret, [row()]),
      buildMeterReadModel(ORG, [row({ organizationId: secret })]),
      buildMeterReadModel(ORG, [row({ dayKey: secret })]),
      buildMeterReadModel(ORG, null),
      buildMeterReadModel(ORG, [row({ tokens: -1 })]),
    ];
    for (const result of results) {
      expect(JSON.stringify(result)).not.toContain("ZZZZ");
      for (const value of Object.values(result)) {
        if (value !== true && typeof value !== "object") {
          expect(value).not.toContain("ZZZZ");
        }
      }
    }
  });
});
