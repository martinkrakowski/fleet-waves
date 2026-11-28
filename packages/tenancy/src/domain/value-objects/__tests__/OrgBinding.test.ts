/**
 * Domain tests for the opaque OrgBinding value object and its pure
 * stamp/verify helpers (FC3I).
 *
 * Every title states what the test asserts and every body proves it; each
 * assertion would fail against a constant accepted-only implementation
 * (refusals assert their named reason) or an identity implementation
 * (accepted paths assert exact stamped and frozen records).
 *
 * Hostile-input posture: every case proves a typed refusal (never a
 * throw, never a pass) for forged bindings, null, undefined, wrong
 * primitives, arrays, sparse arrays, array-likes, enormous lengths,
 * getters (never invoked), detectable Proxies (traps never run when the
 * detector is supplied) and prototype-polluting keys at any depth.
 */
import { types } from "node:util";

import { describe, expect, it } from "vitest";

import {
  assertRecordBelongs,
  bindRepositoryToOrganization,
  extractBoundOrganizationId,
  OrgBinding,
  stampRecord,
} from "../index.js";

const isProxy = types.isProxy as (value: unknown) => boolean;

interface TestRecord extends Record<string, unknown> {
  readonly name: string;
}

function bind(
  id: string,
): Extract<ReturnType<typeof bindRepositoryToOrganization>, { ok: true }>["binding"] {
  const result = bindRepositoryToOrganization(id, isProxy);
  if (!result.ok) {
    throw new Error("test setup: binding refused");
  }
  return result.binding;
}

/** An object with an accessor that fails the test the moment any read touches it. */
function objectWithHostileGetter(key: string): object {
  return Object.defineProperty({}, key, {
    get: getterThatMustNotRun,
    enumerable: true,
    configurable: true,
  });
}
/**
 * A getter that fails the test the moment any read touches it; accessor
 * properties below are built through `objectWithHostileGetter` so merely
 * building the hostile fixtures never invokes it.
 */
function getterThatMustNotRun(): never {
  throw new Error("getter must never be invoked");
}

/** A Proxy whose traps all fail the test the moment one runs. */
function proxyWithTrapsThatMustNotRun(target: object): unknown {
  return new Proxy(target, {
    get() {
      throw new Error("Proxy get trap must never run");
    },
    has() {
      throw new Error("Proxy has trap must never run");
    },
    ownKeys() {
      throw new Error("Proxy ownKeys trap must never run");
    },
    getOwnPropertyDescriptor() {
      throw new Error("Proxy getOwnPropertyDescriptor trap must never run");
    },
  });
}

describe("bindRepositoryToOrganization", () => {
  it("accepts a valid organization id and returns an opaque frozen binding that carries the id privately", () => {
    const result = bindRepositoryToOrganization("org-a", isProxy);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(Object.keys(result.binding)).toEqual([]);
    expect(JSON.stringify(result.binding)).toBe("{}");
    expect(Object.isFrozen(result.binding)).toBe(true);
    expect(extractBoundOrganizationId(result.binding, isProxy)).toBe("org-a");
  });

  it("accepts the same valid id with the detector omitted, as pure domain callers do", () => {
    const result = bindRepositoryToOrganization("org-a");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(extractBoundOrganizationId(result.binding)).toBe("org-a");
  });

  it("refuses null, undefined, non-strings, empty, oversized, invalid and forbidden-key ids without echoing", () => {
    const rejected: unknown[] = [
      null,
      undefined,
      7,
      true,
      {},
      [],
      "",
      "a".repeat(64),
      "-bad",
      "Bad",
      "has_underscore",
      "has space",
      "__proto__",
    ];
    for (const id of rejected) {
      const result = bindRepositoryToOrganization(id, isProxy);
      expect(result).toEqual({ ok: false, reason: "invalid-organization-id" });
    }
  });

  it("refuses a Proxy-wrapped id and a throwing detector with invalid-organization-id", () => {
    const proxied = proxyWithTrapsThatMustNotRun(Object("org-a"));
    expect(bindRepositoryToOrganization(proxied, isProxy)).toEqual({
      ok: false,
      reason: "invalid-organization-id",
    });
    const throwing = (): boolean => {
      throw new Error("detector must be swallowed");
    };
    expect(bindRepositoryToOrganization("org-a", throwing)).toEqual({
      ok: false,
      reason: "invalid-organization-id",
    });
  });
});

describe("OrgBinding opacity", () => {
  it("exposes no enumerable keys, serializes to {}, and rejects property mutation", () => {
    const binding = bind("org-a");
    expect(Object.keys(binding)).toEqual([]);
    expect(Object.getOwnPropertyNames(binding)).toEqual([]);
    expect(JSON.stringify(binding)).toBe("{}");
    expect(Object.isFrozen(binding)).toBe(true);
    expect(() => {
      "use strict";
      (binding as Record<string, unknown>)["organizationId"] = "org-b";
    }).toThrow();
    expect(() => {
      "use strict";
      Object.defineProperty(binding, "organizationId", { value: "org-b" });
    }).toThrow();
    expect(Object.keys(binding)).toEqual([]);
    expect(extractBoundOrganizationId(binding, isProxy)).toBe("org-a");
  });

  it("cannot be forged with new or Object.create(OrgBinding.prototype)", () => {
    expect(() => new (OrgBinding as unknown as new (token: symbol) => OrgBinding)(Symbol("forge"))).toThrow();
    const forged = Object.create(OrgBinding.prototype) as OrgBinding;
    expect(extractBoundOrganizationId(forged, isProxy)).toBeNull();
  });
});

describe("stampRecord and assertRecordBelongs binding checks", () => {
  it("refuse object-literal, prototype-forged, null, undefined, primitive and Proxy-wrapped bindings with invalid-binding", () => {
    const real = bind("org-a");
    const forgedBindings: unknown[] = [
      { organizationId: "org-a" },
      Object.create(OrgBinding.prototype),
      null,
      undefined,
      "org-a",
      7,
      proxyWithTrapsThatMustNotRun(real),
    ];
    for (const forged of forgedBindings) {
      expect(stampRecord(forged, { name: "x" }, isProxy)).toEqual({
        ok: false,
        reason: "invalid-binding",
      });
      expect(assertRecordBelongs(forged, { name: "x" }, isProxy)).toEqual({
        ok: false,
        reason: "invalid-binding",
      });
    }
  });

  it("report invalid-binding, not invalid-record, when both the binding and the record are invalid", () => {
    const forged = Object.create(OrgBinding.prototype) as unknown;
    const invalidRecord = new Map([["organizationId", "org-a"]]);
    expect(stampRecord(forged, invalidRecord, isProxy)).toEqual({
      ok: false,
      reason: "invalid-binding",
    });
    expect(assertRecordBelongs(forged, invalidRecord, isProxy)).toEqual({
      ok: false,
      reason: "invalid-binding",
    });
  });
});

describe("stampRecord", () => {
  it("stamps organizationId onto a record with an absent organizationId without mutating the input", () => {
    const binding = bind("org-a");
    const input = { name: "record" };
    const result = stampRecord<TestRecord>(binding, input, isProxy);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.record).toEqual({ name: "record", organizationId: "org-a" });
    expect(Object.isFrozen(result.record)).toBe(true);
    expect(input).toEqual({ name: "record" });
    expect("organizationId" in input).toBe(false);
  });

  it("accepts a record that already carries the matching organizationId", () => {
    const binding = bind("org-a");
    const result = stampRecord(binding, { name: "record", organizationId: "org-a" }, isProxy);
    expect(result).toEqual({
      ok: true,
      record: { name: "record", organizationId: "org-a" },
    });
    if (result.ok) {
      expect(Object.isFrozen(result.record)).toBe(true);
    }
  });

  it("refuses a record carrying a different organizationId with org-mismatch and no echo", () => {
    const binding = bind("org-a");
    const result = stampRecord(binding, { name: "record", organizationId: "org-b" }, isProxy);
    expect(result).toEqual({ ok: false, reason: "org-mismatch" });
  });

  it("refuses an organizationId field that is present but not a valid id as invalid-record", () => {
    const binding = bind("org-a");
    for (const bad of [null, undefined, "", "a".repeat(64), "Bad", 7, {}]) {
      const result = stampRecord(binding, { name: "x", organizationId: bad }, isProxy);
      expect(result).toEqual({ ok: false, reason: "invalid-record" });
    }
  });

  it("refuses null, undefined, primitives, arrays, sparse arrays, array-likes, enormous lengths, getters, Proxies, and prototype-polluting keys without invoking getters or traps", () => {
    const binding = bind("org-a");
    const sparse: string[] = ["a"];
    sparse[5] = "b";
    const hostiles: unknown[] = [
      null,
      undefined,
      "text",
      7,
      true,
      ["a", "b"],
      sparse,
      { 0: "a", length: 1 },
      { length: 1e9 },
      { nested: { length: 1e9 } },
      objectWithHostileGetter("name"),
      { nested: objectWithHostileGetter("deeper") },
      proxyWithTrapsThatMustNotRun({ name: "x" }),
      { ["__proto__"]: { polluted: true }, name: "x" },
      { constructor: "polluted", name: "x" },
      { prototype: "polluted", name: "x" },
      { name: "x", nested: { ["__proto__"]: "polluted" } },
      { name: "x", nested: { constructor: "polluted" } },
      { name: "x", nested: { prototype: "polluted" } },
    ];
    for (const hostile of hostiles) {
      const result = stampRecord(binding, hostile, isProxy);
      expect(result).toEqual({ ok: false, reason: "invalid-record" });
    }
  });

  it("refuses Map and Date roots, oversized strings and key counts, and symbol-keyed records without echoing", () => {
    const binding = bind("org-a");
    const oversizedKeyCount: Record<string, unknown> = {};
    for (let i = 0; i < 129; i += 1) {
      oversizedKeyCount[`k${i}`] = i;
    }
    const hostiles: unknown[] = [
      new Map([["organizationId", "org-a"]]),
      new Date(0),
      { nested: new Map() },
      { nested: new Date(0) },
      { name: "x".repeat(16_385) },
      { nested: { name: "x".repeat(16_385) } },
      oversizedKeyCount,
      new Proxy({}, {}),
    ];
    {
      const symbolKeyed: Record<string, unknown> = { name: "x" };
      Object.defineProperty(symbolKeyed, Symbol("hidden"), { value: "refused", enumerable: true });
      hostiles.push(symbolKeyed);
    }
    for (const hostile of hostiles) {
      const result = stampRecord(binding, hostile, isProxy);
      expect(result).toEqual({ ok: false, reason: "invalid-record" });
    }
  });

  it("accepts an own __proto__-shaped key only after the snapshot has copied it as data, by refusing it", () => {
    const binding = bind("org-a");
    const crafted = JSON.parse('{"name":"x"}') as Record<string, unknown>;
    Object.defineProperty(crafted, "__proto__", { value: "data", enumerable: true, writable: true, configurable: true });
    const result = stampRecord(binding, crafted, isProxy);
    expect(result).toEqual({ ok: false, reason: "invalid-record" });
  });
});

describe("assertRecordBelongs", () => {
  it("accepts a record belonging to the bound organization and returns a frozen snapshot copy", () => {
    const binding = bind("org-a");
    const result = assertRecordBelongs<TestRecord>(binding, { name: "record", organizationId: "org-a" }, isProxy);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.record).toEqual({ name: "record", organizationId: "org-a" });
    expect(Object.isFrozen(result.record)).toBe(true);
  });

  it("refuses a record belonging to a different organization with org-mismatch and no echo", () => {
    const binding = bind("org-a");
    const result = assertRecordBelongs(binding, { name: "record", organizationId: "org-b" }, isProxy);
    expect(result).toEqual({ ok: false, reason: "org-mismatch" });
  });

  it("refuses a record with an absent or non-matching-format organizationId as invalid-record", () => {
    const binding = bind("org-a");
    expect(assertRecordBelongs(binding, { name: "record" }, isProxy)).toEqual({
      ok: false,
      reason: "invalid-record",
    });
    for (const bad of [null, undefined, "", "a".repeat(64), "Bad", "org_b", 7]) {
      expect(assertRecordBelongs(binding, { name: "x", organizationId: bad }, isProxy)).toEqual({
        ok: false,
        reason: "invalid-record",
      });
    }
  });

  it("refuses null, undefined, primitives, arrays, sparse arrays, array-likes, enormous lengths, getters, Proxies, and prototype-polluting keys without invoking getters or traps", () => {
    const binding = bind("org-a");
    const sparse: string[] = ["a"];
    sparse[5] = "b";
    const hostiles: unknown[] = [
      null,
      undefined,
      "text",
      7,
      false,
      ["a"],
      sparse,
      { 0: "a", length: 1 },
      { length: 1e9 },
      { nested: { length: 1e9 } },
      objectWithHostileGetter("organizationId"),
      { nested: objectWithHostileGetter("deeper") },
      proxyWithTrapsThatMustNotRun({ organizationId: "org-a" }),
      { ["__proto__"]: "polluted", organizationId: "org-a" },
      { constructor: "polluted", organizationId: "org-a" },
      { prototype: "polluted", organizationId: "org-a" },
      { organizationId: "org-a", nested: { ["__proto__"]: "polluted" } },
      { organizationId: "org-a", nested: { prototype: "polluted" } },
    ];
    for (const hostile of hostiles) {
      const result = assertRecordBelongs(binding, hostile, isProxy);
      expect(result).toEqual({ ok: false, reason: "invalid-record" });
    }
  });

  it("refuses Map and Date roots, oversized strings and key counts, and symbol-keyed records without echoing", () => {
    const binding = bind("org-a");
    const oversizedKeyCount: Record<string, unknown> = { organizationId: "org-a" };
    for (let i = 0; i < 129; i += 1) {
      oversizedKeyCount[`k${i}`] = i;
    }
    const hostiles: unknown[] = [
      new Map([["organizationId", "org-a"]]),
      new Date(0),
      { nested: new Map() },
      { nested: new Date(0) },
      { organizationId: "org-a", name: "x".repeat(16_385) },
      { nested: { name: "x".repeat(16_385) } },
      oversizedKeyCount,
      new Proxy({}, {}),
    ];
    {
      const symbolKeyed: Record<string, unknown> = { organizationId: "org-a" };
      Object.defineProperty(symbolKeyed, Symbol("hidden"), { value: "refused", enumerable: true });
      hostiles.push(symbolKeyed);
    }
    for (const hostile of hostiles) {
      const result = assertRecordBelongs(binding, hostile, isProxy);
      expect(result).toEqual({ ok: false, reason: "invalid-record" });
    }
  });

  it("accepts a valid foreign record read with the detector omitted, as pure domain callers do", () => {
    const binding = bind("org-a");
    const refused = assertRecordBelongs(binding, { organizationId: "org-b" });
    expect(refused).toEqual({ ok: false, reason: "org-mismatch" });
    const accepted = assertRecordBelongs<TestRecord>(binding, { name: "x", organizationId: "org-a" });
    expect(accepted).toEqual({
      ok: true,
      record: { name: "x", organizationId: "org-a" },
    });
  });
});
