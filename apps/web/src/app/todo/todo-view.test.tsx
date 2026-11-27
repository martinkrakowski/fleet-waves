/**
 * TodoView rendering and wiring tests.
 *
 * Rendering the TSX under vitest needs a JSX/test transform configuration the
 * workspace does not provide (see `lanes-client.test.tsx`), so the contracts
 * are pinned against the component, model and CSS sources instead. The pure
 * behaviours behind the rendered strings are exercised in `todo-model.test.ts`.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

const TODO_DIR = join(import.meta.dirname);
const read = (...parts: string[]) =>
  readFileSync(join(TODO_DIR, ...parts), "utf8");

const view = read("todo-view.tsx");
const css = read("todo.module.css");
const model = read("todo-model.ts");

describe("TodoView rendered states", () => {
  it("renders listed rows as plain text without HTML injection", () => {
    expect(view).toContain("live · GET /v1/todo ·");
    expect(view).not.toContain("dangerouslySetInnerHTML");
    expect(view).not.toContain("innerHTML");
  });

  it("distinguishes empty station from filter hiding all rows", () => {
    expect(view).toContain("No owner to-dos are recorded on this station.");
    expect(view).toContain("The filter hides ${hiddenCount}.");
    expect(view).toContain("Nothing matches the active project or kind filter.");
    expect(view).toContain("list.entries.length === 0");
    expect(view).toContain("visible.length === 0");
  });

  it("renders error reason verbatim", () => {
    expect(view).toContain("{data.reason}");
  });

  it("renders not-configured without sample rows", () => {
    expect(view).toContain("GET /v1/todo is not served yet, so no to-do list was read. There is");
    expect(view).toContain("no sample to-do list.");
  });
});

describe("TodoView filter and refresh wiring", () => {
  it("renders immediate project and kind filter selects", () => {
    expect(view).toContain('label="Project"');
    expect(view).toContain('label="Kind"');
    expect(view).toContain("<option value=\"all\">All projects</option>");
    expect(view).toContain("TODO_KIND_FILTERS.map((kind) => (");
    expect(view).not.toContain("AlertBox");
  });

  it("filters entries purely and computes the hidden count", () => {
    expect(view).toContain("filterTodoEntries(list.entries, {");
    expect(view).toContain("project: projectFilter");
    expect(view).toContain("kind: kindFilter");
    expect(view).toContain("list.entries.length - visible.length");
    expect(view).toContain("todoProjects(list.entries)");
  });

  it("wires the visible-tab poll and filtered change signals", () => {
    expect(view).toContain(
      "useAutoRefresh(refresh.source, refresh.fallbackReason)",
    );
    expect(view).toContain('kinds: ["owner-item", "question"]');
    expect(view).toContain('enabled: data.view !== "not-configured"');
    expect(view).toContain("todoRefreshSource(");
    expect(view).toContain("data.view === \"error\" ? data.reason : undefined");
  });
});

describe("todo.module.css responsive contract", () => {
  it("uses a three-column group grid on wide viewports", () => {
    expect(css).toMatch(
      /grid-template-columns: repeat\(3, minmax\(0, 1fr\)\)/,
    );
  });

  it("keeps the 720 px single-column breakpoint", () => {
    expect(css).toContain("@media (max-width: 720px)");
    expect(css).toMatch(
      /@media \(max-width: 720px\)[\s\S]*?\.groups \{[\s\S]*?grid-template-columns: 1fr/,
    );
  });

  it("styles a wrapping filter toolbar from globals custom properties", () => {
    expect(css).toContain(".tools");
    expect(css).toContain("flex-wrap: wrap");
    expect(css).toMatch(/var\(--space-\d\)/);
    expect(css).toMatch(/var\(--border-color\)/);
  });
});

describe("todo-model filter exports", () => {
  it("declares the six kind filters and the parse helpers", () => {
    expect(model).toContain("export const TODO_KIND_FILTERS = [");
    expect(model).toMatch(
      /TODO_KIND_FILTERS = \[[\s\S]*?"merge"[\s\S]*?"secret"[\s\S]*?"decision"[\s\S]*?"backup"[\s\S]*?"other"[\s\S]*?\] as const/,
    );
    expect(model).toContain("export function parseKindFilter(");
    expect(model).toContain("export function parseProjectFilter(");
    expect(model).toContain("export function todoProjects(");
    expect(model).toContain("export function filterTodoEntries(");
    expect(model).toContain("export function todoRefreshSource(");
  });
});
