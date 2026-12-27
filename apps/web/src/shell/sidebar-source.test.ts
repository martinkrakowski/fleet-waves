/**
 * Source-text assertions for the mobile sidebar backdrop's semantics, in the
 * style of `view-nav-source.test.ts`. There is no DOM testing library; the
 * web suite reads component source as text.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SHELL_DIR = join(import.meta.dirname);

const read = (base: string, ...parts: string[]) =>
  readFileSync(join(base, ...parts), "utf8");

/** The `sidebar-backdrop` element's JSX opening tag, as written in source. */
function backdropTag(sidebar: string): string {
  const start = sidebar.indexOf('className="sidebar-backdrop"');
  const end = sidebar.indexOf("/>", start);
  return start >= 0 && end > start ? sidebar.slice(start, end) : "";
}

describe("Sidebar backdrop", () => {
  const sidebar = read(SHELL_DIR, "sidebar.tsx");

  it("gives the backdrop a presentation role and a click path", () => {
    const backdrop = backdropTag(sidebar);
    expect(backdrop).toContain('role="presentation"');
    expect(backdrop).toContain("onClick={() => closeDrawer(document.body)}");
    expect(backdrop).not.toContain("onKeyDown");
  });

  it("closes on Escape through the window listener, not the backdrop", () => {
    expect(sidebar).toContain('window.addEventListener("keydown"');
    expect(sidebar).toContain("handleDrawerKey(event, document.body)");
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
    expect(backdropTag(sidebar)).not.toContain("onKeyDown");
  });
});
