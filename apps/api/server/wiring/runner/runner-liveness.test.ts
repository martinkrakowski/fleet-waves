import { describe, expect, it } from "vitest";

import { MAX_TRACKED_RUNNERS, RunnerLivenessStore } from "./runner-liveness";

describe("RunnerLivenessStore", () => {
  it("age is monotonic under an injected clock", () => {
    let clock = 1_000;
    const store = new RunnerLivenessStore({ now: () => clock });

    store.record("runner-1");
    expect(store.ageMs("runner-1")).toBe(0);

    clock = 1_500;
    expect(store.ageMs("runner-1")).toBe(500);

    clock = 1_200;
    expect(store.ageMs("runner-1")).toBe(200);

    clock = 1_500;
    store.record("runner-1");
    clock = 900;
    store.record("runner-1");
    expect(store.ageMs("runner-1")).toBe(0);
    clock = 1_600;
    expect(store.ageMs("runner-1")).toBe(100);

    clock = 1_000;
    expect(store.ageMs("runner-1")).toBe(0);

    expect(store.ageMs("missing")).toBeNull();
    expect(store.ageMs("")).toBeNull();
    expect(store.ageMs(null as unknown as string)).toBeNull();

    for (const bad of ["", "a/b", "../x", "bad\u0001id", " spaced", "x".repeat(129), 42 as unknown as string]) {
      store.record(bad as string);
    }
    expect(store.list()).toEqual([{ runnerId: "runner-1", ageMs: 0 }]);

    clock = Number.NaN;
    store.record("runner-2");
    expect(store.ageMs("runner-1")).toBeNull();
    expect(store.list()).toEqual([]);

    clock = Number.POSITIVE_INFINITY;
    store.record("runner-3");
    expect(store.ageMs("runner-1")).toBeNull();
    expect(store.list()).toEqual([]);

    clock = 2_000;
    expect(store.list()).toEqual([{ runnerId: "runner-1", ageMs: 1_000 }]);
    expect(Object.keys(store.list()[0] ?? {}).sort()).toEqual(["ageMs", "runnerId"]);
  });

  it("the 257th runner evicts the oldest", () => {
    let clock = 0;
    const store = new RunnerLivenessStore({ now: () => clock });
    expect(MAX_TRACKED_RUNNERS).toBe(256);

    for (let i = 0; i < MAX_TRACKED_RUNNERS; i += 1) {
      clock += 1;
      store.record(`r${i}`);
    }
    expect(store.list()).toHaveLength(MAX_TRACKED_RUNNERS);

    clock += 1;
    store.record("r0");
    expect(store.list()).toHaveLength(MAX_TRACKED_RUNNERS);

    clock += 1;
    store.record("r256");
    expect(store.list()).toHaveLength(MAX_TRACKED_RUNNERS);
    expect(store.ageMs("r1")).toBeNull();
    expect(store.ageMs("r0")).not.toBeNull();
    expect(store.ageMs("r256")).toBe(0);
  });
});
