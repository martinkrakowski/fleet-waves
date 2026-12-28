/**
 * Tests for the single route table the breadcrumb and footer derive from.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { footerLines, routeFor } from "./route-facts";

const SHELL_DIR = import.meta.dirname;

describe("route facts", () => {
  it("gives every view menu entry its own label", () => {
    const viewNav = readFileSync(join(SHELL_DIR, "view-nav.tsx"), "utf8");
    const pairs = [...viewNav.matchAll(/href: "(\/[^"]+)",\s*\n\s*label: "([^"]+)"/g)];
    // The assertion count guards against matching nothing and passing vacuously.
    expect(pairs.length).toBeGreaterThanOrEqual(9);
    for (const [, href, label] of pairs) {
      expect(routeFor(href).label).toBe(label);
    }
  });

  it("labels an unknown path as Page", () => {
    expect(routeFor("/nowhere").label).toBe("Page");
    expect(routeFor(null).label).toBe("Page");
    expect(routeFor("/nowhere").href).toBe("");
  });

  it("does not match a route by a bare prefix", () => {
    expect(routeFor("/lanesx").label).toBe("Page");
    expect(routeFor("/lanes/1").label).toBe("Lanes");
  });

  it("says sample data only on a sample route", () => {
    expect(footerLines("/knowledge")).toEqual([
      "sample data",
      "clocks run in the browser",
    ]);
    expect(footerLines("/lanes")).toEqual([
      "reads the API when configured",
      "clocks run in the browser",
    ]);
    const footer = readFileSync(join(SHELL_DIR, "footer.tsx"), "utf8");
    expect(footer).toContain("footerLines");
    expect(footer).not.toContain("fixture");
  });
});
