import { describe, expect, it } from "vitest";

import { SnapshotProjectionStore } from "../server/wiring/snapshots/snapshot-projection.js";

// Cost bounds (snapshot-sections.ts): SNAPSHOT_TOKEN_MAX_LENGTH = 128 and
// SNAPSHOT_PUSH_FIELDS admits exactly 4 keys; no token-count bound exists
// today (a known gap, not asserted here).
const SECTION = "running";
const ISO = "2026-11-30T00:00:00.000Z";

function push(overrides: Record<string, unknown>): Record<string, unknown> {
  return { section: SECTION, revision: 1, tokens: ["tok-a"], pushedAtIso: ISO, ...overrides };
}

describe("SnapshotProjectionStore", () => {
  it("returns {} from read() on a fresh store", () => {
    const store = new SnapshotProjectionStore();
    expect(store.read()).toEqual({});
  });

  it("applies a valid push and stores the section's revision, tokens, and pushedAtIso", () => {
    const store = new SnapshotProjectionStore();
    expect(store.apply(push({}))).toEqual({ outcome: "applied" });
    expect(store.read()).toEqual({
      [SECTION]: { revision: 1, tokens: ["tok-a"], pushedAtIso: ISO },
    });
  });

  it("keeps the stored tokens unchanged when the caller mutates the pushed tokens array after apply", () => {
    const store = new SnapshotProjectionStore();
    const tokens = ["tok-a", "tok-b"];
    expect(store.apply(push({ tokens }))).toEqual({ outcome: "applied" });
    tokens.push("tok-c");
    expect(store.read()).toEqual({
      [SECTION]: { revision: 1, tokens: ["tok-a", "tok-b"], pushedAtIso: ISO },
    });
  });

  it("replaces a section on a higher revision while preserving other stored sections", () => {
    const store = new SnapshotProjectionStore();
    expect(store.apply(push({ section: "train", revision: 3, tokens: ["old"] }))).toEqual({
      outcome: "applied",
    });
    expect(store.apply(push({ revision: 5, tokens: ["new-a", "new-b"] }))).toEqual({
      outcome: "applied",
    });
    expect(store.read()).toEqual({
      train: { revision: 3, tokens: ["old"], pushedAtIso: ISO },
      [SECTION]: { revision: 5, tokens: ["new-a", "new-b"], pushedAtIso: ISO },
    });
  });

  it("returns invalid not-an-object for null, undefined, primitives, and arrays", () => {
    const store = new SnapshotProjectionStore();
    for (const input of [null, undefined, "x", 42, true, []]) {
      expect(store.apply(input)).toEqual({ outcome: "invalid", reason: "not-an-object" });
    }
    expect(store.read()).toEqual({});
  });

  it("returns invalid for unknown section or extra fields without mutating stored state", () => {
    const store = new SnapshotProjectionStore();
    expect(store.apply(push({ section: "unknown" }))).toEqual({
      outcome: "invalid",
      reason: "unknown-section",
    });
    expect(store.apply(push({ extra: 1 }))).toEqual({ outcome: "invalid", reason: "extra-fields" });
    expect(store.read()).toEqual({});
  });

  it("returns invalid invalid-revision for non-positive, non-integer, or non-numeric revisions", () => {
    const store = new SnapshotProjectionStore();
    for (const revision of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "1"]) {
      expect(store.apply(push({ revision }))).toEqual({
        outcome: "invalid",
        reason: "invalid-revision",
      });
    }
    expect(store.read()).toEqual({});
  });

  it("returns invalid tokens-not-tokens for non-arrays, array-likes, empty, over-128-char, or malformed tokens", () => {
    const store = new SnapshotProjectionStore();
    for (const tokens of [
      "tok",
      null,
      { length: 1, 0: "a" },
      [""],
      ["a".repeat(129)],
      ["a/b"],
      ["a b"],
      ["--a"],
    ]) {
      expect(store.apply(push({ tokens }))).toEqual({
        outcome: "invalid",
        reason: "tokens-not-tokens",
      });
    }
    expect(store.read()).toEqual({});
  });

  it("returns invalid for bad pushedAtIso or secret-shaped values", () => {
    const store = new SnapshotProjectionStore();
    for (const pushedAtIso of [42, null, "not-a-timestamp"]) {
      expect(store.apply(push({ pushedAtIso }))).toEqual({
        outcome: "invalid",
        reason: "invalid-pushed-at",
      });
    }
    // Built dynamically so the test source itself stays free of secret literals.
    const secretToken = "ghp_" + "i".repeat(30);
    expect(store.apply(push({ tokens: [secretToken] }))).toEqual({
      outcome: "invalid",
      reason: "secret-shaped",
    });
    expect(store.apply(push({ pushedAtIso: secretToken }))).toEqual({
      outcome: "invalid",
      reason: "secret-shaped",
    });
    expect(store.read()).toEqual({});
  });

  it("refuses non-increasing-revision and preserves existing section state", () => {
    const store = new SnapshotProjectionStore();
    expect(store.apply(push({ revision: 2, tokens: ["keep"] }))).toEqual({ outcome: "applied" });
    for (const revision of [1, 2]) {
      expect(store.apply(push({ revision }))).toEqual({
        outcome: "refused",
        reason: "non-increasing-revision",
      });
    }
    expect(store.read()).toEqual({
      [SECTION]: { revision: 2, tokens: ["keep"], pushedAtIso: ISO },
    });
  });
});
