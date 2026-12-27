/**
 * Unit assertions for the mobile drawer's pure key handler and state read,
 * plus rendered assertions for the drawer's markup: the toggle carries the
 * drawer's state and the drawer it controls. The markup is asserted on its
 * rendered HTML, through `renderToStaticMarkup`, never on the text of its
 * source.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DRAWER_ID, handleDrawerKey, isDrawerOpen } from "./drawer";
import type { ProjectNavData } from "./project-nav-data";
import { Sidebar } from "./sidebar";
import { Topbar } from "./topbar";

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

/** A document whose body carries the drawer's open class, or does not. */
function documentWithDrawer(open: boolean): void {
  vi.stubGlobal("document", {
    body: {
      classList: {
        contains: (name: string) => open && name === "sidebar-open",
      },
    },
  });
}

/** The topbar as the browser receives it, with the drawer in one state. */
function renderTopbar(open: boolean): string {
  documentWithDrawer(open);
  return renderToStaticMarkup(createElement(Topbar));
}

/** The sidebar as the browser receives it, with the drawer in one state. */
function renderSidebar(): string {
  const nav: ProjectNavData = {
    source: "fixture-fallback",
    fallbackReason: null,
    countsReason: null,
    projects: [],
    totalAttempts: null,
  };
  return renderToStaticMarkup(
    createElement(Sidebar, { nav, openQuestions: null, openTodos: null }),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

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

describe("drawer markup", () => {
  it("labels the toggle with its state and the drawer id", () => {
    const closed = renderTopbar(false);
    expect(closed).toContain('aria-expanded="false"');
    expect(closed).toContain(`aria-controls="${DRAWER_ID}"`);

    const open = renderTopbar(true);
    expect(open).toContain('aria-expanded="true"');
    expect(open).toContain(`aria-controls="${DRAWER_ID}"`);
  });

  it("gives the drawer the id the toggle names", () => {
    expect(renderSidebar()).toContain(`id="${DRAWER_ID}"`);
  });
});
