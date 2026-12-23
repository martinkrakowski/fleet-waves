import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ownerTodoListFixture } from "./fixture";
import {
  filterTodoEntries,
  readTodoEntry,
  readTodoFilter,
  readTodoListHeader,
  todoProjectOptions,
  todoViewModel,
  groupForEntry,
  groupTodoEntries,
  sortTodoEntries,
  todoAgeText,
  todoBadgeCount,
  todoClosedByText,
  todoRowHref,
  todoRowLabel,
  todoUnreadSources,
  todoResolvedText,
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

function holey(): unknown[] {
  const a: unknown[] = ["a", "a"];
  delete a[0];
  return a;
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

function revokedProxy(target: object): object {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

describe("readTodoEntry", () => {
  it("returns a fresh copy of a valid row", () => {
    const src = entry({ commands: ["a"] });
    const out = readTodoEntry(src);
    expect(out).toEqual(src);
    expect(out).not.toBe(src);
    expect(out?.commands).not.toBe(src.commands);
  });

  it("refuses non-objects and revoked proxies", () => {
    for (const v of [null, undefined, 1, "x", [], revokedProxy({})]) {
      expect(readTodoEntry(v)).toBeNull();
    }
  });

  it("refuses entry with getter on origin or sort fields", () => {
    for (const field of ["origin", "gating", "sinceIso", "id"] as const) {
      let calls = 0;
      const hostile = { ...entry() };
      Object.defineProperty(hostile, field, {
        get() {
          calls += 1;
          return entry()[field];
        },
        enumerable: true,
        configurable: true,
      });
      expect(readTodoEntry(hostile)).toBeNull();
      expect(calls).toBe(0);
    }
  });

  it("refuses non-finite and negative ageDays", () => {
    for (const ageDays of [NaN, Infinity, -Infinity, "3", -1]) {
      expect(readTodoEntry({ ...entry(), ageDays })).toBeNull();
    }
    expect(readTodoEntry(entry({ ageDays: 0 }))).not.toBeNull();
  });

  it("refuses wrong field types, extra keys and bad lists", () => {
    const base = entry();
    expect(readTodoEntry({ ...base, origin: "x" })).toBeNull();
    expect(readTodoEntry({ ...base, id: "" })).toBeNull();
    expect(readTodoEntry({ ...base, sinceIso: 1 })).toBeNull();
    expect(readTodoEntry({ ...base, projectId: 1 })).toBeNull();
    expect(readTodoEntry({ ...base, subject: undefined })).toBeNull();
    expect(readTodoEntry({ ...base, kind: "nope" })).toBeNull();
    expect(readTodoEntry({ ...base, gating: "yes" })).toBeNull();
    expect(readTodoEntry({ ...base, closedBy: "nobody" })).toBeNull();
    expect(readTodoEntry({ ...base, extra: 1 })).toBeNull();
    expect(readTodoEntry({ ...base, commands: [1] })).toBeNull();
    expect(readTodoEntry({ ...base, commands: { length: 0 } })).toBeNull();
    expect(readTodoEntry({ ...base, gatesLanes: holey() })).toBeNull();
    expect(
      readTodoEntry({ ...base, namesLanes: new Array(1025).fill("a") }),
    ).toBeNull();
    const json = JSON.stringify(base);
    const withProto = JSON.parse(
      `${json.slice(0, -1)},"__proto__":{"a":1}}`,
    ) as unknown;
    expect(readTodoEntry(withProto)).toBeNull();
  });
});

describe("todoAgeText", () => {
  it("todoAgeText never prints NaN", () => {
    for (const v of [NaN, Infinity, -Infinity, -1, 0]) {
      expect(todoAgeText(v)).toBe("today");
    }
    expect(todoAgeText(1)).toBe("1 day");
    expect(todoAgeText(3)).toBe("3 days");
  });
});

describe("filterTodoEntries and readTodoFilter", () => {
  const rows = [
    entry({ id: "a", projectId: "p1", kind: "merge" }),
    entry({ id: "b", projectId: "p2", kind: "secret" }),
    entry({ id: "c", projectId: null, kind: "merge" }),
  ];

  it("filters by project and kind", () => {
    expect(filterTodoEntries(rows, { project: "p1", kind: "all" })).toEqual([
      rows[0],
    ]);
    expect(
      filterTodoEntries(rows, { project: "all", kind: "merge" }),
    ).toEqual([rows[0], rows[2]]);
    expect(filterTodoEntries(rows, { project: "p2", kind: "merge" })).toEqual(
      [],
    );
  });

  it("refuses filter with getter on project and falls back to defaults", () => {
    let calls = 0;
    const filter = {
      get project() {
        calls += 1;
        return "p1";
      },
      kind: "all",
    };
    expect(readTodoFilter(filter)).toEqual({ project: "all", kind: "all" });
    expect(filterTodoEntries(rows, filter)).toEqual(rows);
    expect(calls).toBe(0);
  });

  it("refuses filter with extra key and falls back to defaults", () => {
    expect(
      filterTodoEntries(rows, { project: "p1", kind: "all", extra: 1 }),
    ).toEqual(rows);
  });

  it("refuses filter with __proto__ key and falls back to defaults", () => {
    const filter = JSON.parse(
      '{"project":"p1","kind":"all","__proto__":{"x":1}}',
    ) as unknown;
    expect(readTodoFilter(filter)).toEqual({ project: "all", kind: "all" });
  });

  it("falls back for null, primitives, a revoked proxy and bad values", () => {
    for (const v of [null, undefined, 1, "x", revokedProxy({})]) {
      expect(readTodoFilter(v)).toEqual({ project: "all", kind: "all" });
    }
    expect(readTodoFilter({ project: "", kind: "zzz" })).toEqual({
      project: "all",
      kind: "all",
    });
    expect(readTodoFilter({ project: "p1", kind: "zzz" })).toEqual({
      project: "p1",
      kind: "all",
    });
  });
});

describe("todoViewModel", () => {
  const all = { project: "all", kind: "all" };

  it("returns station-empty with unreadable true and skipped 0 when entries is not a valid array", () => {
    const expected = {
      state: "station-empty",
      unreadable: true,
      hiddenCount: 0,
      skipped: 0,
      groups: { blocking: [], yours: [], clears: [] },
    };
    for (const v of [
      null,
      undefined,
      1,
      "x",
      {},
      { length: 0 },
      revokedProxy([]),
      new Array(1025).fill(0),
    ]) {
      expect(todoViewModel(v, all)).toEqual(expected);
    }
  });

  it("reports an empty list as station-empty and readable", () => {
    expect(todoViewModel([], all)).toMatchObject({
      state: "station-empty",
      unreadable: false,
      skipped: 0,
    });
  });

  it("skips malformed entries and surfaces skipped count", () => {
    const vm = todoViewModel([entry({ id: "ok" }), null, { id: 1 }], all);
    expect(vm.state).toBe("rows");
    expect(vm.skipped).toBe(2);
    expect(vm.groups.yours.map((e) => e.id)).toEqual(["ok"]);
    expect(todoViewModel([null], all)).toMatchObject({
      state: "filtered-empty",
      skipped: 1,
      hiddenCount: 0,
    });
  });

  it("reports rows, hidden counts and filtered-empty", () => {
    const rows = [
      entry({ id: "a", projectId: "p1", gating: true }),
      entry({ id: "b", projectId: "p2" }),
    ];
    const some = todoViewModel(rows, { project: "p1", kind: "all" });
    expect(some.state).toBe("rows");
    expect(some.hiddenCount).toBe(1);
    expect(some.groups.blocking.map((e) => e.id)).toEqual(["a"]);
    const none = todoViewModel(rows, { project: "p3", kind: "all" });
    expect(none.state).toBe("filtered-empty");
    expect(none.hiddenCount).toBe(2);
    expect(none.unreadable).toBe(false);
  });

  it("falls back to showing everything on a hostile filter", () => {
    const rows = [entry({ id: "a" })];
    const vm = todoViewModel(rows, {
      get project() {
        return "zzz";
      },
    });
    expect(vm.state).toBe("rows");
    expect(vm.hiddenCount).toBe(0);
  });
});

describe("todoProjectOptions", () => {
  it("lists distinct readable project ids and ignores the rest", () => {
    expect(
      todoProjectOptions([
        entry({ projectId: "b" }),
        entry({ projectId: "a" }),
        entry({ projectId: "b" }),
        entry({ projectId: null }),
        null,
      ]),
    ).toEqual(["a", "b"]);
    expect(todoProjectOptions(null)).toEqual([]);
  });
});

describe("todo.module.css", () => {
  it("has the 720 px breakpoint", () => {
    const css = readFileSync(
      join(import.meta.dirname, "todo.module.css"),
      "utf8",
    );
    expect(css).toContain("@media (max-width: 720px)");
  });
});

describe("readTodoListHeader", () => {
  const base = {
    schemaVersion: 1,
    readAtIso: "2026-10-30T09:00:00.000Z",
    sources: [
      {
        source: "board",
        repository: null,
        readAtIso: null,
        status: "not-read",
        reason: "x",
      },
    ],
    complete: false,
    counts: { total: 0, gating: 0, yours: 0, clearsItself: 0 },
    parksWithoutItem: 2,
    entries: [entry()],
  };

  it("reads the envelope and lists unread sources", () => {
    expect(readTodoListHeader(base)).toMatchObject({
      rowCount: 1,
      complete: false,
      parksWithoutItem: 2,
      unreadSources: ["board"],
    });
    expect(readTodoListHeader({ ...base, complete: true, sources: [] }))
      .toMatchObject({ complete: true, unreadSources: [] });
  });

  it("never runs a getter on the envelope and treats it as unreadable", () => {
    let calls = 0;
    const hostile = {
      ...base,
      get entries() {
        calls += 1;
        return [entry()];
      },
    };
    const header = readTodoListHeader(hostile);
    expect(calls).toBe(0);
    expect(header.rowCount).toBe(0);
    expect(todoViewModel(header.entries, {}).unreadable).toBe(true);
    expect(readTodoListHeader(null)).toMatchObject({
      rowCount: 0,
      complete: false,
      parksWithoutItem: null,
      unreadSources: [],
    });
    expect(readTodoListHeader({ ...base, parksWithoutItem: NaN }))
      .toMatchObject({ parksWithoutItem: null });
    expect(readTodoListHeader({ ...base, sources: "x" }).complete).toBe(false);
  });
});

describe("todoResolvedText", () => {
  const subject = "the example item";

  it("names the action that was recorded", () => {
    expect(todoResolvedText({ subject, action: "done", outcome: "resolved" })).toBe(
      "Recorded as done: the example item",
    );
    expect(todoResolvedText({ subject, action: "withdraw", outcome: "resolved" })).toBe(
      "Withdrawn: the example item",
    );
  });

  it("says that an unchanged item was not changed, for both actions", () => {
    for (const action of ["done", "withdraw"] as const) {
      expect(todoResolvedText({ subject, action, outcome: "unchanged" })).toBe(
        "Already resolved, nothing was changed: the example item",
      );
    }
  });
});
