import { describe, expect, it } from "vitest";

import {
  parseStopReason,
  SEAT_TRIGGER_CLASSES,
  StopReason,
  STOP_REASONS,
} from "../value-objects/StopReason.vo.js";

describe("parseStopReason", () => {
  it.each(STOP_REASONS.map((value) => [value, value]))(
    "returns the declared class %j unchanged",
    (value, expected) => {
      expect(parseStopReason(value)).toBe(expected);
    },
  );

  it.each([
    ["undefined", undefined],
    ["null", null],
    ["empty string", ""],
    ["wrong case", "Rate-Limited"],
    ["number", 42],
    ["object", {}],
  ])("reads undeclared input %s as unknown", (_label, value) => {
    expect(parseStopReason(value)).toBe("unknown");
  });
});

describe("SEAT_TRIGGER_CLASSES", () => {
  it("contains neither none nor unknown and has 11 entries", () => {
    expect(SEAT_TRIGGER_CLASSES).not.toContain("none");
    expect(SEAT_TRIGGER_CLASSES).not.toContain("unknown");
    expect(SEAT_TRIGGER_CLASSES).toHaveLength(11);
  });
});

describe("runner-unavailable stop class", () => {
  it("is declared, parsed and accepted by create", () => {
    expect(STOP_REASONS).toContain("runner-unavailable");
    expect(SEAT_TRIGGER_CLASSES).toContain("runner-unavailable");
    expect(parseStopReason("runner-unavailable")).toBe("runner-unavailable");
    expect(StopReason.create("runner-unavailable").success).toBe(true);
  });

  it("refuses hostile values with Invalid stop reason and reads them as unknown", () => {
    const hostile: unknown[] = [
      null,
      undefined,
      42,
      true,
      Symbol("runner-unavailable"),
      new Array(1),
      { length: 2, 0: "runner-unavailable" },
      { length: Number.MAX_SAFE_INTEGER },
      new Proxy({}, {}),
      { get value(): never { throw new Error("getter must not run"); } },
      JSON.parse('{"__proto__":"runner-unavailable","constructor":1}'),
      "Runner-Unavailable",
    ];
    for (const value of hostile) {
      expect(parseStopReason(value)).toBe("unknown");
      const created = StopReason.create(value);
      expect(created.success).toBe(false);
      expect(created.error?.message).toBe("Invalid stop reason");
    }
  });
});

describe("StopReason", () => {
  it("accepts a declared class", () => {
    expect(StopReason.create("timeout").success).toBe(true);
  });

  it("refuses an undeclared class", () => {
    expect(StopReason.create("later").success).toBe(false);
  });
});
