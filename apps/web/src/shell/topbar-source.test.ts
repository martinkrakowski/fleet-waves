/**
 * Source-text assertions for the Topbar view controls, in the style of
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
      sliceBetween("prefix [[START middle END]] suffix", "[[START ", " END]]"),
    ).toBe("[[START middle");
  });

  it("returns empty string when start or end marker is missing in synthetic source", () => {
    expect(sliceBetween("prefix middle suffix", "[[START ", " END]]")).toBe("");
    expect(sliceBetween("[[START middle only", "[[START ", " END]]")).toBe("");
    expect(sliceBetween("prefix middle END]]", "[[START ", " END]]")).toBe("");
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
      "x".repeat(MAX_SOURCE_CHARS + 1),
      Object.assign(Object.create(null), { ["__proto__"]: "x" }),
    ];
    for (const input of hostile) {
      expect(sliceBetween(input, "[[START ", " END]]")).toBe("");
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
      sliceBetween("prefix [[START middle END]] suffix", protoLookup["__proto__"], " END]]"),
    ).toBe("");
  });
});

describe("Topbar view-control invariants", () => {
  // Read once per suite; ENOENT/EACCES fails the suite explicitly.
  const topbar = read(SHELL_DIR, "topbar.tsx");

  it("is a client module with no AlertBox, fetch, or confirmation modal", () => {
    expect(topbar.startsWith('"use client";')).toBe(true);
    expect(topbar).not.toContain("AlertBox");
    expect(topbar).not.toContain("fetch(");
    expect(topbar).not.toContain("onConfirm");
  });

  it("toggles the sidebar immediately without a confirmation dialog", () => {
    const toggle = sliceBetween(
      topbar,
      '<IconButton label="Toggle sidebar"',
      "</IconButton>",
    );
    expect(toggle).toContain("onClick={toggleSidebar}");
    expect(toggle).not.toContain("AlertBox");
    expect(topbar).toContain('document.body.classList.toggle("sidebar-open")');
    expect(topbar).toContain('document.body.classList.toggle("sidebar-rail")');
  });

  it("renders the breadcrumb, orchestrator link, Countdown, and ThemeToggle", () => {
    expect(topbar).toContain("ROUTES");
    expect(topbar).toContain("Countdown");
    expect(topbar).toContain("ThemeToggle");
    expect(topbar).toContain('href="/orchestrators"');
  });
});
