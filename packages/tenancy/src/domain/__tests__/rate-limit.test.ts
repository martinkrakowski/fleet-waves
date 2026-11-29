import { readFileSync } from "node:fs";
import { types } from "node:util";

import { describe, expect, it } from "vitest";

import { MAX_RATE_LIMIT, decideRateLimit } from "../rate-limit.js";

const SOURCE = readFileSync(new URL("../rate-limit.ts", import.meta.url), "utf8");

const START = "2026-11-28T10:00:00.000Z";
const LEN = 60_000;
const NOW = "2026-11-28T10:00:10.000Z";

const input = (over: Record<string, unknown> = {}): unknown => ({
  organizationId: "org-a",
  bucket: "api",
  window: { startIso: START, lengthMs: LEN },
  limit: 3,
  count: 0,
  nowIso: NOW,
  ...over,
});

const refusal = (value: unknown, isProxy?: (v: unknown) => boolean): unknown => {
  const result = decideRateLimit(value, isProxy);
  expect(result.outcome).toBe("refused");
  return result;
};

const throwingProxy = (): object =>
  new Proxy(
    {},
    {
      get() {
        throw new Error("trap");
      },
      getOwnPropertyDescriptor() {
        throw new Error("trap");
      },
      getPrototypeOf() {
        throw new Error("trap");
      },
      ownKeys() {
        throw new Error("trap");
      },
    },
  );

describe("decideRateLimit", () => {
  it("contains no clock, randomness, crypto, or process access in rate-limit.ts", () => {
    expect(SOURCE).not.toMatch(/Date\.now/);
    expect(SOURCE).not.toMatch(/new Date\(\s*\)/);
    expect(SOURCE).not.toMatch(/Math\.random/);
    expect(SOURCE).not.toMatch(/\bcrypto\b/);
    expect(SOURCE).not.toMatch(/\bprocess\b/);
  });

  it("allows requests under the limit and increments count", () => {
    expect(decideRateLimit(input({ count: 0 }))).toEqual({
      outcome: "allowed",
      count: 1,
      window: { startIso: START, lengthMs: LEN },
    });
    expect(decideRateLimit(input({ count: 1 }))).toMatchObject({ outcome: "allowed", count: 2 });
  });

  it("allows the limit-th request when count equals limit - 1", () => {
    expect(decideRateLimit(input({ count: 2, limit: 3 }))).toMatchObject({ outcome: "allowed", count: 3 });
  });

  it("refuses over-limit requests with rate-limited, exact retryAfterMs, and auditRow", () => {
    expect(decideRateLimit(input({ count: 3, limit: 3 }))).toEqual({
      outcome: "refused",
      reason: "rate-limited",
      retryAfterMs: 50_000,
      auditRow: { organizationId: "org-a", bucket: "api", atIso: NOW, limit: 3 },
    });
  });

  it("refuses when limit is 0 with rate-limited and auditRow", () => {
    expect(decideRateLimit(input({ limit: 0, count: 0 }))).toEqual({
      outcome: "refused",
      reason: "rate-limited",
      retryAfterMs: 50_000,
      auditRow: { organizationId: "org-a", bucket: "api", atIso: NOW, limit: 0 },
    });
  });

  it("rolls over to count 1 in an aligned window when nowIso is exactly at start + length", () => {
    expect(decideRateLimit(input({ count: 3, nowIso: "2026-11-28T10:01:00.000Z" }))).toEqual({
      outcome: "allowed",
      count: 1,
      window: { startIso: "2026-11-28T10:01:00.000Z", lengthMs: LEN },
    });
  });

  it("rolls over across a long idle gap to the floor-aligned window boundary", () => {
    expect(decideRateLimit(input({ count: 3, nowIso: "2026-11-28T10:05:30.000Z" }))).toEqual({
      outcome: "allowed",
      count: 1,
      window: { startIso: "2026-11-28T10:05:00.000Z", lengthMs: LEN },
    });
  });

  it("computes retryAfterMs as remaining milliseconds until the active window end", () => {
    const at = (nowIso: string): unknown =>
      (decideRateLimit(input({ count: 3, nowIso })) as { retryAfterMs?: number }).retryAfterMs;
    expect(at("2026-11-28T10:00:59.999Z")).toBe(1);
    expect(at("2026-11-28T10:05:30.000Z")).toBeUndefined();
    expect(at(START)).toBe(60_000);
    expect(
      (decideRateLimit(input({ count: 5, limit: 5, nowIso: "2026-11-28T10:01:15.000Z", window: { startIso: START, lengthMs: 90_000 } })) as { retryAfterMs?: number }).retryAfterMs,
    ).toBe(15_000);
  });

  it("keeps decisions for different organizations independent", () => {
    const a = decideRateLimit(input({ organizationId: "org-a", count: 3 }));
    const b = decideRateLimit(input({ organizationId: "org-b", count: 0 }));
    expect(a).toMatchObject({ outcome: "refused", auditRow: { organizationId: "org-a" } });
    expect(b).toMatchObject({ outcome: "allowed", count: 1 });
  });

  it("supports both api and webhook buckets", () => {
    expect(decideRateLimit(input({ bucket: "webhook", count: 3 }))).toMatchObject({
      outcome: "refused",
      auditRow: { bucket: "webhook" },
    });
    expect(decideRateLimit(input({ bucket: "webhook" }))).toMatchObject({ outcome: "allowed" });
    expect(decideRateLimit(input({ bucket: "api" }))).toMatchObject({ outcome: "allowed" });
  });

  it("refuses a non-function isProxy detector with invalid-input", () => {
    for (const bad of [null, "yes", 1, {}, true]) {
      expect(decideRateLimit(input(), bad as never)).toEqual({ outcome: "refused", reason: "invalid-input" });
    }
    expect(decideRateLimit(input(), types.isProxy)).toMatchObject({ outcome: "allowed" });
  });

  it("refuses hostile outer input shapes (null, undefined, primitives, arrays, holes, array-like, getter, Proxy, prototype-polluting keys) without invoking getters", () => {
    let getterRan = false;
    const withGetter = input() as Record<string, unknown>;
    Object.defineProperty(withGetter, "limit", {
      enumerable: true,
      get() {
        getterRan = true;
        return 3;
      },
    });
    const holes = new Array(6);
    const polluted = JSON.parse('{"__proto__": {"x": 1}}') as unknown;
    const cases: unknown[] = [
      null,
      undefined,
      "x",
      7,
      true,
      [],
      holes,
      { length: 3, 0: "a" },
      Object.create({ organizationId: "org-a" }),
      withGetter,
      throwingProxy(),
      polluted,
      input({ constructor: 1 }),
      input({ prototype: 1 }),
      input({ extra: 1 }),
      input({ organizationId: undefined }),
      (({ nowIso: _n, ...rest }) => rest)(input() as Record<string, unknown>),
      input({ organizationId: "a".repeat(5000) }),
    ];
    for (const value of cases) {
      expect(decideRateLimit(value)).toEqual({ outcome: "refused", reason: "invalid-input" });
    }
    expect(decideRateLimit(input(), () => true)).toEqual({ outcome: "refused", reason: "invalid-input" });
    expect(getterRan).toBe(false);
  });

  it("refuses invalid organizationId, bucket, or nowIso with invalid-input", () => {
    const bad: Record<string, unknown>[] = [
      { organizationId: 5 },
      { organizationId: "" },
      { organizationId: "Org_A" },
      { organizationId: "constructor" },
      { organizationId: "-org" },
      { bucket: "other" },
      { bucket: 1 },
      { bucket: "constructor" },
      { nowIso: "2026-02-31T10:00:00.000Z" },
      { nowIso: "not-a-date" },
      { nowIso: 5 },
      { nowIso: "2026-11-28T10:00:10" },
    ];
    for (const over of bad) {
      expect(decideRateLimit(input(over))).toEqual({ outcome: "refused", reason: "invalid-input" });
    }
  });

  it("refuses NaN, Infinity, negative, fractional, unsafe, and over-max limit or count values with invalid-input", () => {
    const values: unknown[] = [
      Number.NaN,
      Infinity,
      -Infinity,
      -1,
      1.5,
      Number.MAX_SAFE_INTEGER + 1,
      "3",
      null,
      -0,
    ];
    for (const key of ["limit", "count"]) {
      for (const value of values) {
        expect(decideRateLimit(input({ [key]: value }))).toEqual({ outcome: "refused", reason: "invalid-input" });
      }
    }
    expect(decideRateLimit(input({ limit: MAX_RATE_LIMIT + 1 }))).toEqual({ outcome: "refused", reason: "invalid-input" });
    expect(decideRateLimit(input({ limit: MAX_RATE_LIMIT, count: 0 }))).toMatchObject({ outcome: "allowed" });
  });

  it("refuses malformed window objects, nested hostile values, invalid startIso, and non-positive or non-integer lengthMs with invalid-window", () => {
    let getterRan = false;
    const getterWindow = { startIso: START } as Record<string, unknown>;
    Object.defineProperty(getterWindow, "lengthMs", {
      enumerable: true,
      get() {
        getterRan = true;
        return LEN;
      },
    });
    const windows: unknown[] = [
      null,
      undefined,
      "w",
      5,
      [],
      [START, LEN],
      {},
      { startIso: START },
      { lengthMs: LEN },
      { startIso: START, lengthMs: LEN, extra: 1 },
      { startIso: START, lengthMs: LEN, constructor: 1 },
      JSON.parse(`{"startIso": "${START}", "lengthMs": 60000, "__proto__": 1}`) as unknown,
      { startIso: START, lengthMs: Number.NaN },
      { startIso: START, lengthMs: Infinity },
      { startIso: START, lengthMs: -0 },
      { startIso: START, lengthMs: 0 },
      { startIso: START, lengthMs: -5 },
      { startIso: START, lengthMs: 1.5 },
      { startIso: START, lengthMs: Number.MAX_SAFE_INTEGER + 1 },
      { startIso: START, lengthMs: "60000" },
      { startIso: undefined, lengthMs: LEN },
      { startIso: "2026-02-31T10:00:00.000Z", lengthMs: LEN },
      { startIso: 5, lengthMs: LEN },
      { startIso: "x".repeat(5000), lengthMs: LEN },
      getterWindow,
      throwingProxy(),
      Object.create({ startIso: START, lengthMs: LEN }),
    ];
    for (const window of windows) {
      expect(decideRateLimit(input({ window }))).toEqual({ outcome: "refused", reason: "invalid-window" });
    }
    const missing = input() as Record<string, unknown>;
    delete missing.window;
    expect(decideRateLimit(missing)).toEqual({ outcome: "refused", reason: "invalid-window" });
    expect(decideRateLimit(input({ window: { startIso: START, lengthMs: LEN } }), () => false)).toMatchObject({ outcome: "allowed" });
    expect(decideRateLimit(input({ window: { startIso: "9999-12-31T23:59:00.000Z", lengthMs: 60_000 }, nowIso: "9999-12-31T23:59:59.000Z" }))).toMatchObject({ outcome: "allowed" });
    expect(
      decideRateLimit(
        input({
          window: { startIso: "9999-12-31T00:00:00.000Z", lengthMs: 1_000 },
          nowIso: "9999-12-31T23:59:59.000-14:00",
        }),
      ),
    ).toEqual({ outcome: "refused", reason: "invalid-window" });
    expect(getterRan).toBe(false);
  });

  it("refuses nowIso strictly before window.startIso with clock-before-window", () => {
    expect(decideRateLimit(input({ nowIso: "2026-11-28T09:59:59.999Z" }))).toEqual({
      outcome: "refused",
      reason: "clock-before-window",
    });
    expect(decideRateLimit(input({ nowIso: START }))).toMatchObject({ outcome: "allowed" });
    expect(
      decideRateLimit(
        input({
          window: { startIso: "2026-11-28T10:00:00.0000005Z", lengthMs: LEN },
          nowIso: "2026-11-28T10:00:00.0000004Z",
        }),
      ),
    ).toEqual({ outcome: "refused", reason: "clock-before-window" });
  });

  it("refuses in-window count above limit with rate-limited and retryAfterMs, and resets on rollover", () => {
    expect(decideRateLimit(input({ count: 10, limit: 3 }))).toMatchObject({
      outcome: "refused",
      reason: "rate-limited",
      retryAfterMs: 50_000,
    });
    expect(decideRateLimit(input({ count: 10, limit: 3, nowIso: "2026-11-28T10:01:00.000Z" }))).toMatchObject({
      outcome: "allowed",
      count: 1,
    });
  });

  it("never echoes rejected input values in any refusal result", () => {
    const secret = "SECRET-VALUE-XYZ";
    const results = [
      decideRateLimit(input({ organizationId: secret })),
      decideRateLimit(input({ bucket: secret })),
      decideRateLimit(input({ nowIso: secret })),
      decideRateLimit(input({ limit: secret })),
      decideRateLimit(input({ count: secret })),
      decideRateLimit(input({ window: { startIso: secret, lengthMs: LEN } })),
      decideRateLimit(input({ window: { startIso: START, lengthMs: secret } })),
      decideRateLimit(input({ [secret]: secret })),
      decideRateLimit(input({ window: { startIso: START, lengthMs: LEN, [secret]: 1 } })),
      decideRateLimit(secret),
    ];
    for (const result of results) {
      expect(result.outcome).toBe("refused");
      expect(JSON.stringify(result)).not.toContain(secret);
      expect(Object.keys(result).sort()).toEqual(["outcome", "reason"]);
    }
    void refusal;
  });
});
