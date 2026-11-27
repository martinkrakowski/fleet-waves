import { describe, expect, it } from "vitest";
import { ownerTodoListFixture } from "./fixture";
import {
  TODO_KIND_FILTERS,
  filterTodoEntries,
  groupForEntry,
  groupTodoEntries,
  parseKindFilter,
  parseProjectFilter,
  sortTodoEntries,
  todoAgeText,
  todoBadgeCount,
  todoClosedByText,
  todoProjects,
  todoRefreshSource,
  todoRowHref,
  todoRowLabel,
  todoUnreadSources,
} from "./todo-model";
import type { OwnerTodoEntry, OwnerTodoList } from "./todo-wire";

function entry(overrides: Partial<OwnerTodoEntry> = {}): OwnerTodoEntry {
  return {
    origin: "owner-item",
    id: "example-item-x",
    projectId: "example-project",
    kind: "other",
    subject: "example subject",
    sinceIso: "2026-10-30T09:00:00.000Z",
    ageDays: 4,
    gating: false,
    gatesLanes: [],
    namesLanes: [],
    questionIds: [],
    closedBy: "owner",
    commands: [],
    ...overrides,
  };
}

describe("groupForEntry", () => {
  it("puts gating rows in blocking", () => {
    expect(groupForEntry(entry({ gating: true, kind: "merge" }))).toBe(
      "blocking",
    );
    expect(groupForEntry(entry({ gating: true, kind: "decision" }))).toBe(
      "blocking",
    );
  });

  it("puts secret, backup and other items in yours", () => {
    expect(groupForEntry(entry({ kind: "secret" }))).toBe("yours");
    expect(groupForEntry(entry({ kind: "backup" }))).toBe("yours");
    expect(groupForEntry(entry({ kind: "other" }))).toBe("yours");
  });

  it("puts merge and decision items and question rows in clears", () => {
    expect(groupForEntry(entry({ kind: "merge" }))).toBe("clears");
    expect(groupForEntry(entry({ kind: "decision" }))).toBe("clears");
    expect(groupForEntry(entry({ origin: "question", kind: "decision" }))).toBe(
      "clears",
    );
  });
});

describe("sortTodoEntries", () => {
  it("returns a new array sorted by gating, then sinceIso, then id", () => {
    const input = [
      entry({
        id: "b",
        sinceIso: "2026-11-01T00:00:00.000Z",
        gating: false,
      }),
      entry({
        id: "a",
        sinceIso: "2026-11-01T00:00:00.000Z",
        gating: false,
      }),
      entry({
        id: "g",
        sinceIso: "2026-10-31T00:00:00.000Z",
        gating: true,
      }),
      entry({
        id: "c",
        sinceIso: "2026-11-02T00:00:00.000Z",
        gating: false,
      }),
    ];
    const sorted = sortTodoEntries(input);
    expect(sorted).not.toBe(input);
    expect(sorted.map((item) => item.id)).toEqual(["g", "a", "b", "c"]);
  });
});

describe("groupTodoEntries", () => {
  it("always has the three group keys, empty groups as empty arrays", () => {
    const groups = groupTodoEntries([]);
    expect(Object.keys(groups).sort()).toEqual(["blocking", "clears", "yours"]);
    expect(groups.blocking).toEqual([]);
    expect(groups.yours).toEqual([]);
    expect(groups.clears).toEqual([]);
  });

  it("partitions sorted rows into the groups", () => {
    const rows = [
      entry({ id: "s", kind: "secret" }),
      entry({ id: "g", gating: true, kind: "merge" }),
      entry({ id: "m", kind: "merge" }),
      entry({ id: "q", origin: "question", kind: "decision" }),
    ];
    const groups = groupTodoEntries(rows);
    expect(groups.blocking.map((item) => item.id)).toEqual(["g"]);
    expect(groups.yours.map((item) => item.id)).toEqual(["s"]);
    expect(groups.clears.map((item) => item.id)).toEqual(["m", "q"]);
  });
});

describe("todoBadgeCount", () => {
  it("counts open rows once, folding a question into its item", () => {
    expect(todoBadgeCount(ownerTodoListFixture)).toBe(3);
    expect(todoBadgeCount(ownerTodoListFixture)).not.toBe(4);
    expect(todoBadgeCount(ownerTodoListFixture)).toBe(
      ownerTodoListFixture.entries.length,
    );
  });
});

describe("todoClosedByText", () => {
  it("maps the four closedBy values", () => {
    expect(todoClosedByText("owner")).toBe("yours to mark done");
    expect(todoClosedByText("merge-observed")).toBe(
      "clears when the merge is observed",
    );
    expect(todoClosedByText("recorded-choice")).toBe(
      "clears when the choice is recorded",
    );
    expect(todoClosedByText("answer")).toBe(
      "clears when the question is answered",
    );
  });
});

describe("todoAgeText", () => {
  it("formats ages and treats zero and negative as today", () => {
    expect(todoAgeText(0)).toBe("today");
    expect(todoAgeText(-3)).toBe("today");
    expect(todoAgeText(1)).toBe("1 day");
    expect(todoAgeText(3)).toBe("3 days");
  });
});

describe("todoRowLabel and todoRowHref", () => {
  it("labels a question row and links it to /questions", () => {
    const questionRow = entry({ origin: "question", kind: "decision" });
    expect(todoRowLabel(questionRow)).toBe("Question");
    expect(todoRowHref(questionRow)).toBe("/questions");
  });

  it("labels an item by its kind word and links nowhere", () => {
    const item = entry({ kind: "secret" });
    expect(todoRowLabel(item)).toBe("Secret");
    expect(todoRowHref(item)).toBeNull();
  });
});

describe("todoUnreadSources", () => {
  it("lists the not-read sources in wire order", () => {
    const list: OwnerTodoList = {
      ...ownerTodoListFixture,
      sources: [
        {
          source: "owner-items",
          repository: null,
          readAtIso: null,
          status: "not-read",
          reason: "lanes not read",
        },
        {
          source: "questions",
          repository: null,
          readAtIso: "2026-11-02T09:00:00.000Z",
          status: "read",
          reason: null,
        },
      ],
    };
    expect(todoUnreadSources(list)).toEqual(["owner-items"]);
  });

  it("returns an empty list when every source was read", () => {
    expect(todoUnreadSources(ownerTodoListFixture)).toEqual([]);
  });
});

describe("the fixture", () => {
  it("uses non-empty, single-line, invented subjects", () => {
    for (const item of ownerTodoListFixture.entries) {
      expect(item.subject).toBeTruthy();
      expect(item.subject).not.toContain("\n");
    }
  });
});

describe("parseKindFilter", () => {
  it("defaults unknown or empty filters to all", () => {
    expect(parseKindFilter(null)).toBe("all");
    expect(parseKindFilter(undefined)).toBe("all");
    expect(parseKindFilter("")).toBe("all");
    expect(parseKindFilter("bogus")).toBe("all");
  });

  it("accepts every declared kind", () => {
    for (const kind of TODO_KIND_FILTERS) {
      expect(parseKindFilter(kind)).toBe(kind);
    }
  });
});

describe("parseProjectFilter", () => {
  it("defaults unknown or empty filters to all", () => {
    expect(parseProjectFilter(null)).toBe("all");
    expect(parseProjectFilter(undefined)).toBe("all");
    expect(parseProjectFilter("")).toBe("all");
    expect(parseProjectFilter("   ")).toBe("all");
  });

  it("trims a project value", () => {
    expect(parseProjectFilter(" example-project ")).toBe("example-project");
  });
});

describe("todoProjects", () => {
  it("returns empty array for non-array or nullish entries", () => {
    for (const bad of [null, undefined, {}, 42, "nope"]) {
      expect(
        todoProjects(bad as unknown as readonly OwnerTodoEntry[]),
      ).toEqual([]);
    }
  });

  it("skips malformed entries and throwing getters without throwing", () => {
    const throwing = {
      get projectId(): string {
        throw new Error("no");
      },
    } as unknown as OwnerTodoEntry;
    const mixed = [
      null,
      7,
      throwing,
      entry({ id: "a", projectId: "alpha" }),
      entry({ id: "b", projectId: null }),
      entry({ id: "c", projectId: "alpha" }),
      entry({ id: "d", projectId: "beta" }),
    ] as readonly OwnerTodoEntry[];
    expect(todoProjects(mixed)).toEqual(["alpha", "beta"]);
  });
});

describe("filterTodoEntries", () => {
  it("returns empty array for non-array or nullish entries", () => {
    for (const bad of [null, undefined, {}, 42, "nope"]) {
      expect(
        filterTodoEntries(bad as unknown as readonly OwnerTodoEntry[], {
          project: "all",
          kind: "all",
        }),
      ).toEqual([]);
    }
  });

  it("skips malformed entries and throwing getters without throwing", () => {
    const throwingKind = {
      get kind(): string {
        throw new Error("no");
      },
    } as unknown as OwnerTodoEntry;
    const rows = [
      null,
      "bad",
      throwingKind,
      entry({ id: "a", projectId: "alpha", kind: "merge" }),
    ] as readonly OwnerTodoEntry[];
    expect(filterTodoEntries(rows, { project: "all", kind: "merge" })).toEqual([
      entry({ id: "a", projectId: "alpha", kind: "merge" }),
    ]);
  });

  it("skips entries whose gating getter throws even when both filters are all", () => {
    const throwingGating = {
      id: "bad",
      kind: "merge",
      get gating(): boolean {
        throw new Error("no");
      },
    } as unknown as OwnerTodoEntry;
    const rows = [throwingGating, entry({ id: "a", kind: "merge" })];
    const visible = filterTodoEntries(rows, { project: "all", kind: "all" });
    expect(visible.map((item) => item.id)).toEqual(["a"]);
    expect(() => groupTodoEntries(visible)).not.toThrow();
  });

  it("skips malformed entries even when both filters are all", () => {
    const throwingKind = {
      get kind(): string {
        throw new Error("no");
      },
    } as unknown as OwnerTodoEntry;
    const throwingProject = {
      get projectId(): string {
        throw new Error("no");
      },
      kind: "merge",
    } as unknown as OwnerTodoEntry;
    const rows = [
      null,
      throwingKind,
      throwingProject,
      entry({ id: "a", kind: "merge" }),
    ] as readonly OwnerTodoEntry[];
    expect(filterTodoEntries(rows, { project: "all", kind: "all" })).toEqual([
      entry({ id: "a", kind: "merge" }),
    ]);
  });

  it("filters by project and kind and returns a new array", () => {
    const rows = [
      entry({ id: "a", projectId: "alpha", kind: "merge" }),
      entry({ id: "b", projectId: "alpha", kind: "secret" }),
      entry({ id: "c", projectId: "beta", kind: "merge" }),
    ];
    expect(
      filterTodoEntries(rows, { project: "alpha", kind: "all" }).map(
        (item) => item.id,
      ),
    ).toEqual(["a", "b"]);
    expect(
      filterTodoEntries(rows, { project: "alpha", kind: "merge" }).map(
        (item) => item.id,
      ),
    ).toEqual(["a"]);
    const everything = filterTodoEntries(rows, {
      project: "all",
      kind: "all",
    });
    expect(everything).not.toBe(rows);
    expect(everything).toEqual(rows);
  });
});

describe("todoRefreshSource", () => {
  it("disables polling for not-configured", () => {
    expect(todoRefreshSource("not-configured")).toEqual({
      source: "fixture-fallback",
      fallbackReason: "api boundary is not configured",
    });
  });

  it("enables retry polling on configured API errors", () => {
    expect(todoRefreshSource("error", "lane read failed")).toEqual({
      source: "fixture-fallback",
      fallbackReason: "lane read failed",
    });
    expect(todoRefreshSource("error")).toEqual({
      source: "fixture-fallback",
      fallbackReason: "api error",
    });
  });

  it("polls the api for listed and empty views", () => {
    expect(todoRefreshSource("listed")).toEqual({
      source: "api",
      fallbackReason: null,
    });
    expect(todoRefreshSource("empty")).toEqual({
      source: "api",
      fallbackReason: null,
    });
  });
});
