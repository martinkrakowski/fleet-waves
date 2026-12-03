/**
 * Source-text assertions for the ThemeToggle view control, in the style of
 * `sidebar-source.test.ts`. There is no DOM testing library; the web suite
 * reads component source as text.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SHELL_DIR = join(import.meta.dirname);

const read = (base: string, ...parts: string[]) =>
  readFileSync(join(base, ...parts), "utf8");

/** O(1) length/type budget: refuse anything above this before scanning. */
const MAX_SOURCE_CHARS = 1_000_000;

/**
 * Bounded marker slice. Cost: O(1) type/length guard (three `typeof` checks
 * and two `.length` reads, no coercion, no property access on non-strings),
 * then an O(n) bounded scan with n <= MAX_SOURCE_CHARS via two `indexOf`
 * passes. Missing or inverted markers yield "" — never the full source.
 */
function sliceBetween(
  source: unknown,
  startMarker: unknown,
  endMarker: unknown,
): string {
  if (
    typeof source !== "string" ||
    typeof startMarker !== "string" ||
    typeof endMarker !== "string"
  ) {
    return "";
  }
  if (
    startMarker.length === 0 ||
    endMarker.length === 0 ||
    source.length > MAX_SOURCE_CHARS
  ) {
    return "";
  }
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  return start >= 0 && end > start ? source.slice(start, end) : "";
}

describe("sliceBetween helper", () => {
  it("extracts the exact bounded slice from a synthetic source with surrounding text", () => {
    // Fails both against a constant "" and against an identity implementation:
    // the expected slice is neither empty nor the full source.
    expect(
      sliceBetween("alpha (|BEGIN| beta (|END|) gamma", "(|BEGIN|", "(|END|"),
    ).toBe("(|BEGIN| beta ");
  });

  it("returns empty string when start or end marker is missing in synthetic source", () => {
    expect(sliceBetween("alpha beta gamma", "(|BEGIN|", "(|END|")).toBe("");
    expect(sliceBetween("(|BEGIN| beta only", "(|BEGIN|", "(|END|")).toBe("");
    expect(sliceBetween("alpha beta (|END|", "(|BEGIN|", "(|END|")).toBe("");
  });

  it("refuses hostile inputs with empty string without invoking getters", () => {
    let getterCalls = 0;
    const hostile: unknown[] = [
      null,
      undefined,
      42,
      // An array hole, built without a sparse literal (no-sparse-arrays).
      (() => {
        const holed: unknown[] = new Array(2);
        holed[1] = "a";
        return holed;
      })(),
      Object.defineProperty({}, "length", {
        get() {
          getterCalls++;
          throw new Error("boom");
        },
      }),
      new Proxy({}, {}),
      { length: 2, 0: "a", 1: "b" },
      "y".repeat(MAX_SOURCE_CHARS + 1),
      Object.assign(Object.create(null), { ["__proto__"]: "x" }),
    ];
    for (const input of hostile) {
      expect(sliceBetween(input, "(|BEGIN|", "(|END|")).toBe("");
    }
    // The `typeof` guard runs before any property read, so the getter never
    // fires; a Proxy that lies consistently in every trap is an accepted
    // residual.
    expect(getterCalls).toBe(0);
    // A "__proto__" lookup that resolves through the prototype chain to a
    // non-string marker is refused by the string-type guard.
    const protoLookup: Record<string, unknown> = {};
    expect(typeof protoLookup["__proto__"]).not.toBe("string");
    expect(
      sliceBetween("alpha (|BEGIN| beta (|END|)", protoLookup["__proto__"], "(|END|"),
    ).toBe("");
  });
});

describe("ThemeToggle view-control invariants", () => {
  // Read once per suite; ENOENT/EACCES fails the suite explicitly.
  const themeToggle = read(SHELL_DIR, "theme-toggle.tsx");

  it("is a client module with no AlertBox, fetch, or confirmation modal", () => {
    expect(themeToggle.startsWith('"use client";')).toBe(true);
    expect(themeToggle).not.toContain("AlertBox");
    expect(themeToggle).not.toContain("fetch(");
    expect(themeToggle).not.toContain("onConfirm");
    expect(themeToggle).not.toContain("confirm(");
  });

  it("persists the selected theme directly in localStorage and document dataset", () => {
    const button = sliceBetween(themeToggle, "<IconButton", ">");
    expect(button).toContain('label="Switch theme"');
    expect(themeToggle).toContain(
      "document.documentElement.dataset.theme = next",
    );
    expect(themeToggle).toContain('localStorage.setItem("theme", next)');
    expect(themeToggle).toContain("setTheme(next)");
  });
});
