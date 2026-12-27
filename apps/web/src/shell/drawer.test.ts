/**
 * Unit assertions for the mobile drawer's pure key handler and state read,
 * plus source-text assertions that the toggle and the drawer carry their
 * ARIA wiring. There is no DOM testing library; the source checks read
 * component source as text, in the style of `sidebar-source.test.ts`.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { handleDrawerKey, isDrawerOpen } from "./drawer";

const SHELL_DIR = join(import.meta.dirname);

/** A minimal fake body: records `remove` calls, no document involved. */
function fakeBody(open: boolean) {
  const removed: string[] = [];
  return {
    removed,
    body: {
      classList: {
        contains: (name: string) => open && name === "sidebar-open",
        remove: (name: string) => {
          removed.push(name);
        },
      },
    },
  };
}

describe("drawer key handling", () => {
  it("closes an open drawer on Escape", () => {
    const { body, removed } = fakeBody(true);
    expect(handleDrawerKey({ key: "Escape" }, body)).toBe(true);
    expect(removed).toEqual(["sidebar-open"]);
  });

  it("ignores other keys and a closed drawer", () => {
    const open = fakeBody(true);
    expect(handleDrawerKey({ key: "Enter" }, open.body)).toBe(false);
    expect(open.removed).toEqual([]);

    const closed = fakeBody(false);
    expect(handleDrawerKey({ key: "Escape" }, closed.body)).toBe(false);
    expect(closed.removed).toEqual([]);

    expect(handleDrawerKey({ key: "Escape" }, null)).toBe(false);
  });
});

describe("drawer state read", () => {
  it("reads as closed without a document", () => {
    expect(isDrawerOpen(null)).toBe(false);
    expect(isDrawerOpen(undefined)).toBe(false);
    const closed = fakeBody(false);
    expect(isDrawerOpen(closed.body)).toBe(false);
  });

  it("reads an open fake body as open", () => {
    const { body } = fakeBody(true);
    expect(isDrawerOpen(body)).toBe(true);
  });
});

describe("drawer ARIA wiring in source", () => {
  const topbar = readFileSync(join(SHELL_DIR, "topbar.tsx"), "utf8");
  const sidebar = readFileSync(join(SHELL_DIR, "sidebar.tsx"), "utf8");

  it("labels the toggle with its state and the drawer id", () => {
    expect(topbar).toContain("ariaExpanded={drawerOpen}");
    expect(topbar).toContain(`ariaControls={DRAWER_ID}`);
    expect(sidebar).toContain(`id={DRAWER_ID}`);
  });

  it("registers the window Escape listener in an effect, not on the backdrop", () => {
    const effectStart = sidebar.indexOf("useEffect(");
    const effectEnd = sidebar.indexOf(", []);", effectStart);
    expect(effectStart).toBeGreaterThanOrEqual(0);
    expect(effectEnd).toBeGreaterThan(effectStart);
    const effect = sidebar.slice(effectStart, effectEnd);
    expect(effect).toContain('window.addEventListener("keydown", onKeyDown)');
    expect(effect).toContain(
      'return () => window.removeEventListener("keydown", onKeyDown)',
    );

    const backdrop = sidebar.slice(
      sidebar.indexOf('className="sidebar-backdrop"'),
      sidebar.indexOf("/>", sidebar.indexOf('className="sidebar-backdrop"')),
    );
    expect(backdrop).not.toContain("onKeyDown");
  });
});
