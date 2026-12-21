import { types } from "node:util";
import { describe, expect, it } from "vitest";

import { laneRunOwnedPathsOverlap } from "../lane-run-packages.js";
import { evaluateQueueCandidates } from "../queue-candidates.js";

interface Cand {
  id: string;
  tier: number;
  dependsOn: string[];
  ownedPaths: string[];
  hasHold: boolean;
  holdReason: string | null;
  declaredSizeEstimate: number;
}

function cand(id: string, over: Partial<Cand> = {}): Cand {
  return {
    id,
    tier: 1,
    dependsOn: [],
    ownedPaths: [`src/${id}.ts`],
    hasHold: false,
    holdReason: null,
    declaredSizeEstimate: 10,
    ...over,
  };
}

function input(
  candidates: unknown[],
  over: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    candidates,
    mergedUnitIds: [],
    liveUnitIds: [],
    runningPaths: [],
    tier2Running: 0,
    tier2Limit: 2,
    maxCount: 10,
    maxSizeEstimate: 100,
    ...over,
  };
}

function run(value: unknown) {
  return evaluateQueueCandidates(value, types.isProxy);
}

function reasons(value: unknown): Record<string, string> {
  const result = run(value);
  if (!result.ok) {
    throw new Error(result.reason);
  }
  return Object.fromEntries(result.refused.map((r) => [r.id, r.reason]));
}

describe("evaluateQueueCandidates refusal reasons", () => {
  it("selects a clean candidate", () => {
    expect(run(input([cand("a")]))).toEqual({
      ok: true,
      selected: ["a"],
      deferred: [],
      refused: [],
    });
  });

  it("refuses a held unit and carries the token", () => {
    const result = run(
      input([cand("a", { hasHold: true, holdReason: "owner-hold" })]),
    );
    expect(result).toMatchObject({
      ok: true,
      selected: [],
      refused: [{ id: "a", reason: "hold", holdReason: "owner-hold" }],
    });
  });

  it("refuses an already merged unit", () => {
    expect(reasons(input([cand("a")], { mergedUnitIds: ["a"] }))).toEqual({
      a: "already-merged",
    });
  });

  it("refuses a unit with a live run", () => {
    expect(reasons(input([cand("a")], { liveUnitIds: ["a"] }))).toEqual({
      a: "live-run",
    });
  });

  it("refuses an unmerged dependency, accepts a merged one", () => {
    const list = [cand("a", { dependsOn: ["m"] }), cand("b", { dependsOn: ["x"] })];
    expect(reasons(input(list, { mergedUnitIds: ["m"] }))).toEqual({
      b: "dependency-unmerged",
    });
  });

  it("refuses overlap with a running path, by equality and by directory", () => {
    const list = [
      cand("a", { ownedPaths: ["pkg/x.ts"] }),
      cand("b", { ownedPaths: ["pkg/sub/deep.ts"] }),
      cand("c", { ownedPaths: ["other"] }),
      cand("d", { ownedPaths: ["pkgs/x.ts"] }),
    ];
    expect(
      reasons(input(list, { runningPaths: ["pkg/x.ts", "pkg/sub", "other/f.ts"] })),
    ).toEqual({ a: "path-overlap", b: "path-overlap", c: "path-overlap" });
  });

  it("refuses at the Tier 2 limit", () => {
    expect(
      reasons(input([cand("a", { tier: 2 })], { tier2Running: 2 })),
    ).toEqual({ a: "tier2-limit" });
  });

  it("refuses an oversized unit", () => {
    expect(
      reasons(input([cand("a", { declaredSizeEstimate: 101 })])),
    ).toEqual({ a: "size" });
  });

  it("refuses malformed candidates, including duplicates", () => {
    const list = [
      cand("a"),
      { id: "b" },
      cand("a", { ownedPaths: ["z.ts"] }),
      cand("c", { ownedPaths: ["../etc"] }),
      cand("d", { tier: 3 }),
      cand("e", { dependsOn: ["e"] }),
    ];
    expect(reasons(input(list))).toEqual({
      a: "malformed",
      b: "malformed",
      c: "malformed",
      d: "malformed",
      e: "malformed",
    });
  });

  it("applies precedence: each reason loses to the one before it", () => {
    const all = cand("a", {
      hasHold: true,
      tier: 2,
      dependsOn: ["x"],
      ownedPaths: ["p.ts"],
      declaredSizeEstimate: 999,
    });
    const base = { mergedUnitIds: ["a"], liveUnitIds: ["a"], runningPaths: ["p.ts"], tier2Running: 2 };
    expect(reasons(input([all], base))).toEqual({ a: "hold" });
    const noHold = { ...all, hasHold: false };
    expect(reasons(input([noHold], base))).toEqual({ a: "already-merged" });
    expect(reasons(input([noHold], { ...base, mergedUnitIds: [] }))).toEqual({ a: "live-run" });
    expect(
      reasons(input([noHold], { ...base, mergedUnitIds: [], liveUnitIds: [] })),
    ).toEqual({ a: "dependency-unmerged" });
    const noDep = { ...noHold, dependsOn: [] };
    const rest = { ...base, mergedUnitIds: [], liveUnitIds: [] };
    expect(reasons(input([noDep], rest))).toEqual({ a: "path-overlap" });
    expect(reasons(input([noDep], { ...rest, runningPaths: [] }))).toEqual({
      a: "tier2-limit",
    });
    expect(
      reasons(input([noDep], { ...rest, runningPaths: [], tier2Running: 0, tier2Limit: 1 })),
    ).toEqual({ a: "size" });
  });
});

describe("evaluateQueueCandidates ordering and selection", () => {
  it("puts an unblocker first, then Tier 1 before Tier 2, then id", () => {
    const list = [
      cand("z1"),
      cand("a2", { tier: 2 }),
      cand("b1"),
      cand("u2", { tier: 2 }),
      cand("waits", { dependsOn: ["u2"] }),
    ];
    const result = run(input(list));
    expect(result).toMatchObject({
      selected: ["u2", "b1", "z1", "a2"],
      refused: [{ id: "waits", reason: "dependency-unmerged" }],
    });
  });

  it("releases a chain one link at a time", () => {
    const list = [
      cand("c", { dependsOn: ["b"] }),
      cand("b", { dependsOn: ["a"] }),
      cand("a", { dependsOn: ["m"] }),
    ];
    const result = run(input(list, { mergedUnitIds: ["m"] }));
    expect(result).toMatchObject({ selected: ["a"] });
    expect(reasons(input(list, { mergedUnitIds: ["m"] }))).toEqual({
      b: "dependency-unmerged",
      c: "dependency-unmerged",
    });
  });

  it("counts running plus already selected Tier 2 runs", () => {
    const list = [cand("a", { tier: 2 }), cand("b", { tier: 2 }), cand("c", { tier: 2 })];
    const result = run(input(list, { tier2Running: 1, tier2Limit: 2 }));
    expect(result).toMatchObject({
      selected: ["a"],
      refused: [
        { id: "b", reason: "tier2-limit" },
        { id: "c", reason: "tier2-limit" },
      ],
    });
  });

  it("refuses the second of two overlapping selected candidates", () => {
    const list = [
      cand("a", { ownedPaths: ["pkg/file.ts"] }),
      cand("b", { ownedPaths: ["pkg"] }),
      cand("c", { ownedPaths: ["pkg/file.ts/x"] }),
    ];
    const result = run(input(list));
    expect(result).toMatchObject({
      selected: ["a"],
      refused: [
        { id: "b", reason: "path-overlap" },
        { id: "c", reason: "path-overlap" },
      ],
    });
  });

  it("defers eligible candidates beyond maxCount without refusing them", () => {
    const result = run(input([cand("a"), cand("b"), cand("c")], { maxCount: 2 }));
    expect(result).toMatchObject({ selected: ["a", "b"], deferred: ["c"], refused: [] });
  });

  it("is deterministic", () => {
    const list = [cand("b"), cand("a", { tier: 2 }), cand("c", { hasHold: true })];
    expect(run(input(list))).toEqual(run(input(list)));
    expect(run(input([...list].reverse()))).toMatchObject({
      selected: ["b", "a"],
    });
  });
});

describe("evaluateQueueCandidates hostile input", () => {
  const invalid = { ok: false, reason: "invalid-input" };

  it("refuses non-objects and missing or extra keys", () => {
    for (const bad of [null, 1, "x", [], {}, { ...input([]), extra: 1 }]) {
      expect(run(bad)).toEqual(invalid);
    }
    const missing = input([]);
    delete missing.maxCount;
    expect(run(missing)).toEqual(invalid);
  });

  it("refuses bad scalar settings", () => {
    for (const key of ["tier2Running", "tier2Limit", "maxCount", "maxSizeEstimate"]) {
      for (const bad of [-1, 1.5, "1", Number.NaN, Infinity, null]) {
        expect(run(input([], { [key]: bad }))).toEqual(invalid);
      }
    }
  });

  it("refuses a getter without invoking it", () => {
    let calls = 0;
    const hostile = input([]);
    Object.defineProperty(hostile, "candidates", {
      enumerable: true,
      get() {
        calls += 1;
        return [];
      },
    });
    expect(run(hostile)).toEqual(invalid);
    expect(calls).toBe(0);
  });

  it("refuses a getter inside a candidate", () => {
    let calls = 0;
    const hostile = cand("a");
    Object.defineProperty(hostile, "tier", {
      enumerable: true,
      get() {
        calls += 1;
        return 1;
      },
    });
    expect(run(input([hostile]))).toEqual(invalid);
    expect(calls).toBe(0);
  });

  it("refuses a Proxy at the top and inside", () => {
    expect(run(new Proxy(input([]), {}))).toEqual(invalid);
    expect(run(input([new Proxy(cand("a"), {})]))).toEqual(invalid);
    expect(run(input([cand("a")], { mergedUnitIds: new Proxy([], {}) }))).toEqual(invalid);
  });

  it("refuses a sparse array", () => {
    const sparse = new Array<unknown>(2);
    sparse[1] = cand("a");
    expect(run(input(sparse))).toEqual(invalid);
    expect(run(input([], { mergedUnitIds: new Array<string>(1) }))).toEqual(invalid);
  });

  it("refuses oversized arrays with a typed bound", () => {
    const many = Array.from({ length: 1001 }, (_, i) => cand(`u${i}`));
    expect(run(input(many))).toEqual({ ok: false, reason: "over-bound" });
    const paths = Array.from({ length: 2001 }, (_, i) => `r/${i}`);
    expect(run(input([], { runningPaths: paths }))).toEqual(invalid);
    const huge = Array.from({ length: 5002 }, (_, i) => `m${i}`);
    expect(run(input([], { mergedUnitIds: huge }))).toEqual({
      ok: false,
      reason: "over-bound",
    });
  });

  it("accepts the documented maxima and refuses one past them per unit", () => {
    const max = cand("a", {
      ownedPaths: Array.from({ length: 64 }, (_, i) => `d/${i}`),
      dependsOn: Array.from({ length: 32 }, (_, i) => `dep${i}`),
    });
    const deps = Array.from({ length: 32 }, (_, i) => `dep${i}`);
    expect(run(input([max], { mergedUnitIds: deps }))).toMatchObject({ selected: ["a"] });
    const tooManyPaths = cand("b", {
      ownedPaths: Array.from({ length: 65 }, (_, i) => `d/${i}`),
    });
    const tooManyDeps = cand("c", {
      dependsOn: Array.from({ length: 33 }, (_, i) => `dep${i}`),
    });
    expect(reasons(input([tooManyPaths, tooManyDeps]))).toEqual({
      b: "malformed",
      c: "malformed",
    });
  });

  it("does not let prototype keys through", () => {
    const polluted = JSON.parse(
      '{"id":"a","tier":1,"dependsOn":[],"ownedPaths":[],"hasHold":false,"holdReason":null,"declaredSizeEstimate":1,"__proto__":{"hasHold":true}}',
    ) as unknown;
    expect(reasons(input([polluted]))).toEqual({ a: "malformed" });
    for (const id of ["constructor", "toString", "hasOwnProperty"]) {
      expect(run(input([cand(id)]))).toMatchObject({ selected: [id] });
    }
    expect(run(input([cand("__proto__")]))).toMatchObject({
      refused: [{ id: "#0", reason: "malformed" }],
    });
    expect(run(input([cand("a")], { mergedUnitIds: ["__proto__"] }))).toEqual(
      invalid,
    );
    expect(({} as Record<string, unknown>).hasHold).toBeUndefined();
  });

  it("never throws on an throwing proxy detector", () => {
    const result = evaluateQueueCandidates(input([cand("a")]), () => {
      throw new Error("boom");
    });
    expect(result.ok).toBe(false);
  });
});

describe("evaluateQueueCandidates path and id contract", () => {
  it("treats a trailing slash and a trailing glob as the same subtree root", () => {
    const variants = ["a/b", "a/b/", "a/b/**", "a/b/*"];
    for (const running of variants) {
      for (const owned of variants) {
        expect(
          reasons(
            input([cand("x", { ownedPaths: [owned] })], { runningPaths: [running] }),
          ),
        ).toEqual({ x: "path-overlap" });
      }
    }
    expect(
      reasons(
        input([cand("x", { ownedPaths: ["packages/a/file.ts"] })], {
          runningPaths: ["packages/a/**"],
        }),
      ),
    ).toEqual({ x: "path-overlap" });
    expect(
      run(input([cand("x", { ownedPaths: ["a/bc/"] })], { runningPaths: ["a/b/**"] })),
    ).toMatchObject({ selected: ["x"] });
  });

  it("refuses any other glob-like or slash-malformed path as malformed", () => {
    for (const bad of ["a/*/b", "a/b*", "**", "*", "/", "a//b", "a/{b,c}", "a/b?", "!a", "a/b//**", "a/**/**", "/a", " a/b", "a/b ", "a/b\u00a0", "a /b", "a/b /**", "a/b/** ", "a\\b", "a\tb", "a/./b", "a/.."]) {
      expect(reasons(input([cand("x", { ownedPaths: [bad] })]))).toEqual({
        x: "malformed",
      });
      expect(run(input([cand("x")], { runningPaths: [bad] }))).toEqual({
        ok: false,
        reason: "invalid-input",
      });
    }
  });

  it("refuses a padded path that names an ancestor of a running path, on either side", () => {
    const padded = ["packages/a/src ", " packages/a/src", "packages/a/src\n"];
    for (const path of padded) {
      const owned = cand("x", { ownedPaths: [path] });
      expect(reasons(input([owned], { runningPaths: ["packages/a/src/file.ts"] }))).toEqual({ x: "malformed" });
      const inner = cand("x", { ownedPaths: ["packages/a/src/file.ts"] });
      expect(run(input([inner], { runningPaths: [path] }))).toEqual({ ok: false, reason: "invalid-input" });
    }
  });

  it("gives the admission predicate's answer for every pair of awkward paths, against running and selected units", () => {
    const paths = [
      "a", "a/", "a//", "a/*", "a/**", "a/**/", "a/*/", "a/b", "a/b/**/", "a/b//", "a/bc", "a/b/c.ts", "a/b.ts", "ab", "A/b",
      "packages", "packages/work-execution", "packages/work-execution/src/**", "packages/work-execution/src/domain/index.ts",
      "packages/work-execution/src/domain/index.ts/", "packages/work-execution/src/domain", "packages/unknown/src/index.ts",
      "yarn.lock", "yarn.lock/", "yarn.lock/x", ".architecture", ".architecture/manifest.yaml", ".architecture/manifest.yaml/**",
      "a-b/c", "a b/c", "a/[id]/x.ts", "a/[id]/**", "constructor/x", "__proto__",
    ];
    const sets = [
      ...paths.map((path) => [path]),
      ["yarn.lock", "yarn.lock/"],
      ["yarn.lock", "z.ts"],
      ["packages/work-execution/src/domain/index.ts", "z.ts"],
      ["packages/work-execution/src/domain/index.ts", "yarn.lock"],
      ["a/b", "a/b/**"],
      ["a/b/c.ts", "packages/work-execution/src/domain/index.ts"],
    ];
    let overlaps = 0;
    for (const left of sets) {
      for (const right of sets) {
        const expected = laneRunOwnedPathsOverlap(
          { repository: "r", ownedPaths: right },
          { repository: "r", ownedPaths: left },
        );
        overlaps += expected ? 1 : 0;
        const label = JSON.stringify([left, right]);
        const running = run(input([cand("x", { ownedPaths: right })], { runningPaths: left }));
        expect(running, label).toMatchObject({ ok: true, selected: expected ? [] : ["x"] });
        const chosen = run(input([cand("p", { ownedPaths: left }), cand("q", { ownedPaths: right })]));
        expect(chosen, label).toMatchObject({ ok: true, selected: expected ? ["p"] : ["p", "q"] });
      }
    }
    expect(overlaps).toBeGreaterThan(sets.length);
    expect(overlaps).toBeLessThan(sets.length * sets.length);
  });

  it("finds an overlap among many claims whatever order they were made in", () => {
    const running = ["yarn.lock", "packages/work-execution/src/domain/index.ts", "packages/work-execution/src/domain/x.ts", "yarn.lock/"];
    for (const runningPaths of [running, [...running].reverse()]) {
      const list = [cand("d", { ownedPaths: ["packages/work-execution/src/domain"] }), cand("y", { ownedPaths: ["yarn.lock"] })];
      expect(reasons(input(list, { runningPaths }))).toEqual({ d: "path-overlap", y: "path-overlap" });
    }
  });

  it("refuses a candidate with no owned paths", () => {
    const list = [cand("a", { ownedPaths: [] }), cand("b", { ownedPaths: [] })];
    expect(reasons(input(list))).toEqual({ a: "malformed", b: "malformed" });
  });

  it("refuses every occurrence of a duplicate id, even malformed ones, in input order", () => {
    const list = [cand("d"), cand("d", { tier: 9 }), cand("e"), cand("d")];
    const result = run(input(list));
    expect(result).toMatchObject({
      selected: ["e"],
      refused: [
        { id: "d", reason: "malformed" },
        { id: "d", reason: "malformed" },
        { id: "d", reason: "malformed" },
      ],
    });
    expect(run(input(list))).toEqual(result);
  });
});

