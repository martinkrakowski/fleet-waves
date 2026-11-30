// Direct unit tests for the staged snapshot projection store
// (SnapshotProjectionStore, which delegates parsing to parseSnapshotPush).
// Cost bounds of the checked paths: SNAPSHOT_TOKEN_MAX_LENGTH (128) per token
// and SNAPSHOT_PUSH_FIELDS (4 keys); no token-count bound exists today, and
// parseSnapshotPush reads its fields directly rather than via own property
// descriptors — neither is asserted here.
import { describe, expect, it } from "vitest";

import { SnapshotProjectionStore } from "../server/wiring/snapshots/snapshot-projection.js";

const ISO = "2026-11-30T00:00:00.000Z";

function validPush(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    section: "running",
    revision: 1,
    tokens: ["alpha", "beta-1"],
    pushedAtIso: ISO,
    ...overrides,
  };
}

describe("SnapshotProjectionStore", () => {
  it("returns an empty projection from read() on a fresh store", () => {
    const store = new SnapshotProjectionStore();
    expect(store.read()).toEqual({});
  });

  it("applies a valid push and stores the section, isolated from later input mutation", () => {
    const store = new SnapshotProjectionStore();
    const tokens = ["alpha", "beta-1"];
    expect(
      store.apply({ section: "running", revision: 3, tokens, pushedAtIso: ISO }),
    ).toEqual({ outcome: "applied" });
    // Mutating the original input tokens after apply does not change the stored tokens.
    tokens.push("gamma");
    tokens[0] = "changed";
    expect(store.read()).toEqual({
      running: { revision: 3, tokens: ["alpha", "beta-1"], pushedAtIso: ISO },
    });
  });

  it("replaces a section on a higher revision while preserving other sections", () => {
    const store = new SnapshotProjectionStore();
    expect(
      store.apply({ section: "train", revision: 1, tokens: ["t1"], pushedAtIso: ISO }),
    ).toEqual({ outcome: "applied" });
    expect(
      store.apply({ section: "parks", revision: 5, tokens: ["p1"], pushedAtIso: ISO }),
    ).toEqual({ outcome: "applied" });
    expect(
      store.apply({ section: "train", revision: 2, tokens: ["t2"], pushedAtIso: ISO }),
    ).toEqual({ outcome: "applied" });
    const projection = store.read();
    expect(projection.train).toEqual({ revision: 2, tokens: ["t2"], pushedAtIso: ISO });
    expect(projection.parks).toEqual({ revision: 5, tokens: ["p1"], pushedAtIso: ISO });
  });

  it("returns invalid not-an-object for null, undefined, primitives, and arrays", () => {
    const store = new SnapshotProjectionStore();
    for (const bad of [null, undefined, "x", 42, true, []]) {
      expect(store.apply(bad)).toEqual({ outcome: "invalid", reason: "not-an-object" });
      expect(store.read()).toEqual({});
    }
  });

  it("returns invalid for unknown section or extra fields without mutating stored state", () => {
    const store = new SnapshotProjectionStore();
    expect(
      store.apply({ section: "running", revision: 1, tokens: ["a"], pushedAtIso: ISO }),
    ).toEqual({ outcome: "applied" });
    const before = store.read();

    expect(store.apply(validPush({ section: "unknown" }))).toEqual({
      outcome: "invalid",
      reason: "unknown-section",
    });
    expect(store.apply(validPush({ extra: "field" }))).toEqual({
      outcome: "invalid",
      reason: "extra-fields",
    });
    // The stored section is unchanged by refused pushes.
    expect(store.read()).toEqual(before);
  });

  it("returns invalid invalid-revision for non-positive, non-integer, or non-numeric revisions", () => {
    const store = new SnapshotProjectionStore();
    for (const revision of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "1"]) {
      expect(store.apply(validPush({ revision }))).toEqual({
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
      ["a".repeat(129)], // over SNAPSHOT_TOKEN_MAX_LENGTH (128)
      ["a/b"],
      ["a b"],
      ["--a"],
      ["ok", "a b"],
    ]) {
      expect(store.apply(validPush({ tokens }))).toEqual({
        outcome: "invalid",
        reason: "tokens-not-tokens",
      });
    }
    expect(store.read()).toEqual({});
  });

  it("returns invalid for bad pushedAtIso or secret-shaped values", () => {
    const store = new SnapshotProjectionStore();
    for (const pushedAtIso of [42, null, ["x"], "not-a-date", "2026-13-45T00:00:00Z"]) {
      expect(store.apply(validPush({ pushedAtIso }))).toEqual({
        outcome: "invalid",
        reason: "invalid-pushed-at",
      });
    }
    // Secret-shaped token and pushedAtIso are refused as secret-shaped. The
    // value is assembled so it is secret-shaped at runtime while the source
    // line carries no credential-shaped literal.
    const secretShaped = "sk-" + "a".repeat(24);
    expect(store.apply(validPush({ tokens: [secretShaped] }))).toEqual({
      outcome: "invalid",
      reason: "secret-shaped",
    });
    expect(store.apply(validPush({ pushedAtIso: secretShaped }))).toEqual({
      outcome: "invalid",
      reason: "secret-shaped",
    });
    expect(store.read()).toEqual({});
  });

  it("refuses non-increasing-revision and preserves existing section state", () => {
    const store = new SnapshotProjectionStore();
    expect(
      store.apply({ section: "halt", revision: 7, tokens: ["h1"], pushedAtIso: ISO }),
    ).toEqual({ outcome: "applied" });
    // Equal revision and lower revision are both refused.
    expect(
      store.apply({ section: "halt", revision: 7, tokens: ["h2"], pushedAtIso: ISO }),
    ).toEqual({ outcome: "refused", reason: "non-increasing-revision" });
    expect(
      store.apply({ section: "halt", revision: 6, tokens: ["h3"], pushedAtIso: ISO }),
    ).toEqual({ outcome: "refused", reason: "non-increasing-revision" });
    // The prior stored entry is kept in both cases.
    expect(store.read()).toEqual({
      halt: { revision: 7, tokens: ["h1"], pushedAtIso: ISO },
    });
  });
});
