import { types } from "node:util";
import { describe, expect, it } from "vitest";

import { planReviewParts } from "../review-parts.js";

function changedFile(
  path: string,
  diffBytes: number,
): { readonly path: string; readonly diffBytes: number } {
  return { path, diffBytes };
}

describe("planReviewParts", () => {
  it("puts every file in exactly one part", () => {
    const files = [
      changedFile("src/a.ts", 6),
      changedFile("src/b.ts", 4),
      changedFile("src/c.ts", 3),
      changedFile("src/d.ts", 3),
      changedFile("src/e.ts", 2),
      changedFile("src/f.ts", 2),
      changedFile("src/g.ts", 1),
      changedFile("src/h.ts", 1),
    ];

    const result = planReviewParts(files, 10, types.isProxy);

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const plannedFiles = result.parts.flatMap((part) => part.files);
    expect(plannedFiles).toHaveLength(files.length);
    expect(new Set(plannedFiles.map((file) => file.path))).toEqual(
      new Set(files.map((file) => file.path)),
    );
    expect(
      plannedFiles.every(
        (file) =>
          files.filter((candidate) => candidate.path === file.path).length ===
          1,
      ),
    ).toBe(true);
    expect(result.parts.every((part) => part.diffBytes <= 10)).toBe(true);
    expect(result.parts.length).toBeLessThanOrEqual(6);
    for (const part of result.parts) {
      expect(part.diffBytes).toBe(
        part.files.reduce((total, file) => total + file.diffBytes, 0),
      );
    }
  });

  it("keeps a source file with its test when they fit", () => {
    const result = planReviewParts(
      [
        changedFile("src/payments.ts", 60),
        changedFile("src/payments.test.ts", 40),
        changedFile("src/other.ts", 30),
      ],
      100,
      types.isProxy,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const pairedPart = result.parts.find((part) =>
      part.files.some((file) => file.path === "src/payments.ts"),
    );
    expect(pairedPart?.files.map((file) => file.path)).toEqual([
      "src/payments.ts",
      "src/payments.test.ts",
    ]);
    expect(pairedPart?.diffBytes).toBe(100);
  });

  it("keeps a source file with a same-base-name test in another directory when they fit", () => {
    const result = planReviewParts(
      [
        changedFile("src/payments.ts", 40),
        changedFile("tests/payments.test.ts", 30),
      ],
      70,
      types.isProxy,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.parts).toHaveLength(1);
    expect(result.parts[0]?.files.map((file) => file.path)).toEqual([
      "src/payments.ts",
      "tests/payments.test.ts",
    ]);
  });

  it("keeps a source file with a test in a __tests__ directory when they fit", () => {
    const result = planReviewParts(
      [
        changedFile("src/payments.ts", 40),
        changedFile("src/__tests__/payments.ts", 30),
      ],
      70,
      types.isProxy,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.parts).toHaveLength(1);
    expect(result.parts[0]?.files.map((file) => file.path)).toEqual([
      "src/payments.ts",
      "src/__tests__/payments.ts",
    ]);
  });

  it("uses a source/test pair as one group when that keeps the plan within six parts", () => {
    const files = [
      changedFile("src/paired.ts", 40),
      changedFile("src/paired.test.ts", 40),
      changedFile("src/other-a.ts", 70),
      changedFile("src/other-b.ts", 70),
      changedFile("src/other-c.ts", 70),
      changedFile("src/other-d.ts", 70),
      changedFile("src/other-e.ts", 70),
    ];

    const result = planReviewParts(files, 100, types.isProxy);

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.parts).toHaveLength(6);
    const pairedPart = result.parts.find((part) =>
      part.files.some((file) => file.path === "src/paired.ts"),
    );
    expect(pairedPart?.files.map((file) => file.path)).toEqual([
      "src/paired.ts",
      "src/paired.test.ts",
    ]);
  });

  it("keeps a source and test separate when their combined size exceeds the budget", () => {
    const result = planReviewParts(
      [
        changedFile("src/payments.ts", 60),
        changedFile("src/payments.test.ts", 60),
      ],
      100,
      types.isProxy,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.parts).toHaveLength(2);
    expect(result.parts.map((part) => part.files[0]?.path)).toEqual([
      "src/payments.ts",
      "src/payments.test.ts",
    ]);
  });

  it("keeps a source with the test that still fits it when several tests share its base name", () => {
    const result = planReviewParts(
      [
        changedFile("src/widget.ts", 8),
        changedFile("src/widget.test.ts", 5),
        changedFile("src/widget.spec.ts", 2),
      ],
      10,
      types.isProxy,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const sourcePart = result.parts.find((part) =>
      part.files.some((file) => file.path === "src/widget.ts"),
    );
    expect(sourcePart?.files.map((file) => file.path)).toEqual([
      "src/widget.ts",
      "src/widget.spec.ts",
    ]);
    expect(result.parts.flatMap((part) => part.files)).toHaveLength(3);
  });

  it("does not fuse unrelated source files that have the same base name", () => {
    const files = [
      changedFile("packages/a/src/foo.ts", 4),
      changedFile("packages/b/src/foo.ts", 4),
      changedFile("src/other-a.ts", 6),
      changedFile("src/other-b.ts", 6),
      changedFile("src/other-c.ts", 6),
      changedFile("src/other-d.ts", 6),
      changedFile("src/other-e.ts", 6),
      changedFile("src/other-f.ts", 6),
    ];

    const result = planReviewParts(files, 10, types.isProxy);

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.parts).toHaveLength(6);
    expect(result.parts.flatMap((part) => part.files)).toHaveLength(
      files.length,
    );
  });

  it("answers cannot-split for one file over the budget", () => {
    const result = planReviewParts(
      [changedFile("src/large.ts", 51)],
      50,
      types.isProxy,
    );

    expect(result).toEqual({
      ok: false,
      reason: "cannot-split",
      cause: "file-too-large",
      path: "src/large.ts",
    });
  });

  it("answers cannot-split past six parts", () => {
    const files = Array.from({ length: 7 }, (_, index) =>
      changedFile(`src/file-${index}.ts`, 10),
    );

    const result = planReviewParts(files, 10, types.isProxy);

    expect(result).toEqual({
      ok: false,
      reason: "cannot-split",
      cause: "too-many-parts",
    });
  });

  it("plans two thousand distinct-size files in bounded time", () => {
    const files = Array.from({ length: 2000 }, (_, index) =>
      changedFile(`src/file-${index}.ts`, (index % 97) + 1),
    );
    const budget = 20_000;

    const started = Date.now();
    const result = planReviewParts(files, budget, types.isProxy);
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThan(5000);
    expect(result).toEqual(planReviewParts(files, budget, types.isProxy));
    if (!result.ok) {
      expect(result.reason).toBe("cannot-split");
      return;
    }
    const plannedFiles = result.parts.flatMap((part) => part.files);
    expect(plannedFiles).toHaveLength(files.length);
    expect(new Set(plannedFiles.map((file) => file.path))).toEqual(
      new Set(files.map((file) => file.path)),
    );
    expect(result.parts.every((part) => part.diffBytes <= budget)).toBe(true);
  });

  it("keeps every fitting source and test pair together in a large same-base group", () => {
    const files = Array.from({ length: 17 }, (_, index) =>
      changedFile(`src/d${index}/x.ts`, 20),
    ).flatMap((source, index) => [
      source,
      changedFile(`src/d${index}/x.test.ts`, 10),
    ]);

    const result = planReviewParts(files, 100, types.isProxy);

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    for (const source of files.filter((file) => file.path.endsWith("/x.ts"))) {
      const part = result.parts.find((candidate) =>
        candidate.files.some((file) => file.path === source.path),
      );
      const testPath = source.path.replace(/\.ts$/, ".test.ts");
      expect(part?.files.some((file) => file.path === testPath)).toBe(true);
    }
  });

  it("refuses a null, undefined, or wrong-primitive files value as invalid-input", () => {
    for (const files of [null, undefined, 42, "files", true]) {
      expect(planReviewParts(files as unknown, 100, types.isProxy)).toEqual({
        ok: false,
        reason: "invalid-input",
      });
    }
  });

  it("refuses a non-iterable or array-like files value as invalid-input", () => {
    const arrayLike = { 0: changedFile("src/a.ts", 1), length: 1 };

    expect(planReviewParts(arrayLike as unknown, 100, types.isProxy)).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    expect(
      planReviewParts({ iterable: true } as unknown, 100, types.isProxy),
    ).toEqual({
      ok: false,
      reason: "invalid-input",
    });
  });

  it("refuses an array hole as invalid-input", () => {
    const files = [changedFile("src/a.ts", 1)];
    files.length = 2;

    expect(planReviewParts(files, 100, types.isProxy)).toEqual({
      ok: false,
      reason: "invalid-input",
    });
  });

  it("refuses an accessor-bearing file without invoking the getter", () => {
    let getterCalls = 0;
    const file: Record<string, unknown> = { diffBytes: 1 };
    Object.defineProperty(file, "path", {
      enumerable: true,
      get: () => {
        getterCalls += 1;
        return "src/a.ts";
      },
    });

    expect(planReviewParts([file], 100, types.isProxy)).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    expect(getterCalls).toBe(0);
  });

  it("refuses a Proxy before any other operation on it", () => {
    let trapCalls = 0;
    const files = new Proxy([changedFile("src/a.ts", 1)], {
      get(target, property, receiver) {
        trapCalls += 1;
        return Reflect.get(target, property, receiver);
      },
      ownKeys(target) {
        trapCalls += 1;
        return Reflect.ownKeys(target);
      },
    });

    expect(planReviewParts(files, 100, types.isProxy)).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    expect(trapCalls).toBe(0);
  });

  it("refuses a nested Proxy before any operation on it", () => {
    let trapCalls = 0;
    const nested = new Proxy(changedFile("src/a.ts", 1), {
      get(target, property, receiver) {
        trapCalls += 1;
        return Reflect.get(target, property, receiver);
      },
      ownKeys(target) {
        trapCalls += 1;
        return Reflect.ownKeys(target);
      },
    });

    expect(planReviewParts([nested], 100, types.isProxy)).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    expect(trapCalls).toBe(0);
  });

  it("refuses a Proxy byte budget before any other operation on it", () => {
    let trapCalls = 0;
    const budget = new Proxy(
      { value: 100 },
      {
        get(target, property, receiver) {
          trapCalls += 1;
          return Reflect.get(target, property, receiver);
        },
      },
    );

    expect(planReviewParts([], budget as unknown, types.isProxy)).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    expect(trapCalls).toBe(0);
  });

  it("refuses prototype-polluting keys as invalid-input", () => {
    const polluted = { path: "src/a.ts", diffBytes: 1 };
    Object.defineProperty(polluted, "__proto__", {
      value: { polluted: true },
      enumerable: true,
    });

    expect(planReviewParts([polluted], 100, types.isProxy)).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    expect(
      planReviewParts(
        [{ ...changedFile("src/a.ts", 1), constructor: "polluted" }],
        100,
        types.isProxy,
      ),
    ).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    expect(
      planReviewParts(
        [{ ...changedFile("src/a.ts", 1), prototype: "polluted" }],
        100,
        types.isProxy,
      ),
    ).toEqual({
      ok: false,
      reason: "invalid-input",
    });
  });

  it("refuses more than 2000 files as over-bound", () => {
    const files = Array.from({ length: 2001 }, (_, index) =>
      changedFile(`src/file-${index}.ts`, 1),
    );

    expect(planReviewParts(files, 100, types.isProxy)).toEqual({
      ok: false,
      reason: "over-bound",
    });
  });

  it("accepts exactly 2000 files", () => {
    const files = Array.from({ length: 2000 }, (_, index) =>
      changedFile(`src/file-${index}.ts`, 1),
    );

    const result = planReviewParts(files, 2000, types.isProxy);

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.parts).toHaveLength(1);
    expect(result.parts[0]?.files).toHaveLength(2000);
  });

  it("refuses an enormous files length as over-bound before walking it", () => {
    const files = new Array(2 ** 32 - 1);

    expect(planReviewParts(files, 100, types.isProxy)).toEqual({
      ok: false,
      reason: "over-bound",
    });
  });

  it("refuses an enormous files length without invoking an index getter", () => {
    let getterCalls = 0;
    const files = new Array(2 ** 32 - 1);
    Object.defineProperty(files, 0, {
      configurable: true,
      enumerable: true,
      get: () => {
        getterCalls += 1;
        return changedFile("src/file-0.ts", 1);
      },
    });

    expect(planReviewParts(files, 100, types.isProxy)).toEqual({
      ok: false,
      reason: "over-bound",
    });
    expect(getterCalls).toBe(0);
  });

  it("refuses an accessor-bearing byte budget without invoking the getter", () => {
    let getterCalls = 0;
    const budget = {};
    Object.defineProperty(budget, "value", {
      configurable: true,
      enumerable: true,
      get: () => {
        getterCalls += 1;
        return 100;
      },
    });

    expect(planReviewParts([], budget as unknown, types.isProxy)).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    expect(getterCalls).toBe(0);
  });

  it("refuses a malformed file record as invalid-input", () => {
    const invalidFiles: readonly unknown[] = [
      [],
      null,
      "src/a.ts",
      { path: "src/a.ts" },
      { diffBytes: 1 },
      { path: "", diffBytes: 1 },
      { path: 7, diffBytes: 1 },
      { path: "src/a.ts", diffBytes: -1 },
      { path: "src/a.ts", diffBytes: 1.5 },
      { path: "src/a.ts", diffBytes: Number.NaN },
      { path: "src/a.ts", diffBytes: 1, extra: true },
    ];

    for (const file of invalidFiles) {
      expect(planReviewParts([file], 100, types.isProxy)).toEqual({
        ok: false,
        reason: "invalid-input",
      });
    }
  });

  it("refuses duplicate file paths as invalid-input", () => {
    const result = planReviewParts(
      [changedFile("src/a.ts", 1), changedFile("src/a.ts", 2)],
      100,
      types.isProxy,
    );

    expect(result).toEqual({
      ok: false,
      reason: "invalid-input",
    });
  });

  it("refuses an invalid byte budget as invalid-input", () => {
    for (const budget of [
      null,
      undefined,
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "100",
    ]) {
      expect(planReviewParts([], budget as unknown, types.isProxy)).toEqual({
        ok: false,
        reason: "invalid-input",
      });
    }
  });

  it("refuses a missing Proxy detector as invalid-input", () => {
    expect(planReviewParts([], 100, undefined as never)).toEqual({
      ok: false,
      reason: "invalid-input",
    });
  });

  it("refuses a throwing Proxy detector as invalid-input", () => {
    const detector = (): boolean => {
      throw new Error("detector failed");
    };

    expect(planReviewParts([], 100, detector)).toEqual({
      ok: false,
      reason: "invalid-input",
    });
  });

  it("refuses a non-enumerable own file property as invalid-input", () => {
    const file: Record<string, unknown> = { diffBytes: 1 };
    Object.defineProperty(file, "path", {
      value: "src/a.ts",
      enumerable: false,
    });

    expect(planReviewParts([file], 100, types.isProxy)).toEqual({
      ok: false,
      reason: "invalid-input",
    });
  });

  it("returns the same ordered plan for the same input", () => {
    const files = [
      changedFile("src/b.ts", 30),
      changedFile("src/a.ts", 40),
      changedFile("src/c.ts", 20),
    ];

    const first = planReviewParts(files, 50, types.isProxy);
    const second = planReviewParts(files, 50, types.isProxy);

    expect(first).toEqual(second);
    expect(first).toEqual({
      ok: true,
      parts: [
        {
          files: [
            { path: "src/b.ts", diffBytes: 30 },
            { path: "src/c.ts", diffBytes: 20 },
          ],
          diffBytes: 50,
        },
        {
          files: [{ path: "src/a.ts", diffBytes: 40 }],
          diffBytes: 40,
        },
      ],
    });
  });

  it("returns an immutable empty plan for no changed files", () => {
    const result = planReviewParts([], 100, types.isProxy);

    expect(result).toEqual({
      ok: true,
      parts: [],
    });
    expect(result.ok && Object.isFrozen(result.parts)).toBe(true);
  });

  it("returns an immutable plan isolated from later input changes", () => {
    const files = [{ path: "src/a.ts", diffBytes: 10 }];
    const result = planReviewParts(files, 10, types.isProxy);
    files[0]!.diffBytes = 99;

    expect(result).toEqual({
      ok: true,
      parts: [
        {
          files: [{ path: "src/a.ts", diffBytes: 10 }],
          diffBytes: 10,
        },
      ],
    });
    expect(result.ok && Object.isFrozen(result.parts)).toBe(true);
    expect(result.ok && Object.isFrozen(result.parts[0]?.files)).toBe(true);
  });
});
