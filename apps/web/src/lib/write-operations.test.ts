/**
 * Unit tests for the write-operation map skeleton (UI-T6b).
 *
 * The production map is empty, so every lookup is refused; the safe-path
 * helpers are tested against the exact refusal table of the brief.
 */

import { describe, expect, it } from "vitest";
import {
  WRITE_OPERATIONS,
  isSafePathParam,
  isSafeTargetPath,
  lookupWriteOperation,
  type WriteOperationSpec,
} from "./write-operations";

describe("WRITE_OPERATIONS", () => {
  it("is an empty frozen skeleton with zero enabled operations", () => {
    expect(Object.keys(WRITE_OPERATIONS)).toEqual([]);
    expect(Object.isFrozen(WRITE_OPERATIONS)).toBe(true);
  });
});

describe("isSafePathParam", () => {
  it("accepts ordinary identifiers of 1..128 safe characters", () => {
    expect(isSafePathParam("a")).toBe(true);
    expect(isSafePathParam("attempt-123.json")).toBe(true);
    expect(isSafePathParam("A_b.c-9")).toBe(true);
    expect(isSafePathParam("x".repeat(128))).toBe(true);
  });

  it("refuses non-strings and empty strings", () => {
    expect(isSafePathParam(undefined)).toBe(false);
    expect(isSafePathParam(null)).toBe(false);
    expect(isSafePathParam(123)).toBe(false);
    expect(isSafePathParam({})).toBe(false);
    expect(isSafePathParam(["a"])).toBe(false);
    expect(isSafePathParam("")).toBe(false);
  });

  it("refuses traversal and separator characters", () => {
    expect(isSafePathParam(".")).toBe(false);
    expect(isSafePathParam("..")).toBe(false);
    expect(isSafePathParam("a/b")).toBe(false);
    expect(isSafePathParam("a\\b")).toBe(false);
    expect(isSafePathParam("a?b")).toBe(false);
    expect(isSafePathParam("a#b")).toBe(false);
    expect(isSafePathParam("a b")).toBe(false);
    expect(isSafePathParam("a\tb")).toBe(false);
    expect(isSafePathParam("a\nb")).toBe(false);
    expect(isSafePathParam("a\u0000b")).toBe(false);
  });

  it("refuses strings longer than 128 characters", () => {
    expect(isSafePathParam("x".repeat(129))).toBe(false);
  });
});

describe("isSafeTargetPath", () => {
  it("accepts /v1/ paths with safe segments", () => {
    expect(isSafeTargetPath("/v1/attempts")).toBe(true);
    expect(isSafeTargetPath("/v1/projects/p1/attempts/a1/evidence.json")).toBe(true);
    // Long, but every segment stays within the 128-character parameter limit.
    expect(isSafeTargetPath(`/v1/${("a".repeat(120) + "/").repeat(4) + "b"}`)).toBe(true);
  });

  it("refuses non-strings and non-/v1/ paths", () => {
    expect(isSafeTargetPath(undefined)).toBe(false);
    expect(isSafeTargetPath(null)).toBe(false);
    expect(isSafeTargetPath(42)).toBe(false);
    expect(isSafeTargetPath("")).toBe(false);
    expect(isSafeTargetPath("/v1")).toBe(false);
    expect(isSafeTargetPath("/v1/")).toBe(false);
    expect(isSafeTargetPath("/v2/attempts")).toBe(false);
    expect(isSafeTargetPath("v1/attempts")).toBe(false);
    expect(isSafeTargetPath("//v1/attempts")).toBe(false);
    expect(isSafeTargetPath("/v1//attempts")).toBe(false);
  });

  it("refuses traversal, dot segments, trailing slashes and separators", () => {
    expect(isSafeTargetPath("/v1/..")).toBe(false);
    expect(isSafeTargetPath("/v1/a/../b")).toBe(false);
    expect(isSafeTargetPath("/v1/.")).toBe(false);
    expect(isSafeTargetPath("/v1/./a")).toBe(false);
    expect(isSafeTargetPath("/v1/a/.")).toBe(false);
    expect(isSafeTargetPath("/v1/a/")).toBe(false);
    expect(isSafeTargetPath("/v1/a?b")).toBe(false);
    expect(isSafeTargetPath("/v1/a#b")).toBe(false);
    expect(isSafeTargetPath("/v1/a\\b")).toBe(false);
    expect(isSafeTargetPath("/v1/a b")).toBe(false);
  });

  it("refuses paths longer than 512 characters", () => {
    expect(
      isSafeTargetPath(`/v1/${("a".repeat(120) + "/").repeat(4) + "b".repeat(25)}`),
    ).toBe(false);
    expect(isSafeTargetPath(`/v1/${"a".repeat(505)}`)).toBe(false);
  });
});

describe("lookupWriteOperation", () => {
  it("returns null for every id while the production map is empty", () => {
    expect(lookupWriteOperation("attempt-append")).toBeNull();
    expect(lookupWriteOperation("")).toBeNull();
    expect(lookupWriteOperation(undefined)).toBeNull();
    expect(lookupWriteOperation(null)).toBeNull();
    expect(lookupWriteOperation(123)).toBeNull();
    expect(lookupWriteOperation({})).toBeNull();
  });

  it("refuses prototype-polluting ids even against a populated registry", () => {
    const registry = Object.freeze({
      "append-evidence": {
        id: "append-evidence",
        method: "POST",
        scope: "message",
        buildPath: () => "/v1/evidence",
      } satisfies WriteOperationSpec,
    });
    expect(lookupWriteOperation("append-evidence", registry)).not.toBeNull();
    expect(lookupWriteOperation("__proto__", registry)).toBeNull();
    expect(lookupWriteOperation("constructor", registry)).toBeNull();
    expect(lookupWriteOperation("prototype", registry)).toBeNull();
    expect(lookupWriteOperation("", registry)).toBeNull();
  });
});
